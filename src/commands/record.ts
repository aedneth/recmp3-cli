import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import pc from 'picocolors';
import type { AgentContext } from '../agent/context.js';
import { pickAutoSource } from '../audio/auto-source.js';
import { getAudioFactory } from '../audio/capture.js';
import { findFfmpeg } from '../audio/ffmpeg.js';
import type { AudioCaptureFactory } from '../audio/types.js';
import { loadConfig, recordingDirOf } from '../config/load.js';
import type { RecmpConfig } from '../config/schema.js';
import { ensureUploadConsent } from '../consent.js';
import { RecmpError } from '../errors.js';
import { makePolisher, saveTranscript } from '../live/finalize.js';
import { LiveSession } from '../live/session.js';
import { buildEndpoints, resolveLanguage, vocabulary } from '../live/setup.js';
import { systemAudioSource } from '../live/stream.js';
import { copyToClipboard } from '../output/clipboard.js';
import { buildOutputPath, generateRecordingName } from '../output/filenames.js';
import { writeTranscriptFiles } from '../output/writer.js';
import { transcribeWithChunking } from '../transcription/chunking.js';
import { createProvider, providerUploads } from '../transcription/registry.js';
import type { TranscriptionResult } from '../transcription/types.js';
import { runLiveRecorderTUI } from '../tui/live-recorder.js';
import { type RecorderResult, runRecorderTUI } from '../tui/recorder.js';

export interface RecordOptions {
  name?: string;
  out?: string;
  transcribe?: boolean;
  mp3?: boolean;
  provider?: string;
  lang?: string;
  source?: string;
  duration?: string;
  tui?: boolean; // commander sets false for --no-tui
  copy?: boolean;
  print?: boolean;
  system?: boolean;
  raw?: boolean;
  legacy?: boolean;
}

/**
 * Resolve the capture source. Precedence: --source flag → config.audio.source
 * (which env RECMP3_SOURCE may have overridden). The literal "auto" triggers
 * physical-mic auto-detection via the factory's source list.
 */
export async function resolveSource(
  opts: Pick<RecordOptions, 'source' | 'system'>,
  config: RecmpConfig,
  factory: AudioCaptureFactory
): Promise<string> {
  if (opts.system) return systemAudioSource();
  const requested = opts.source ?? config.audio.source;
  if (requested !== 'auto') return requested;
  const sources = await factory.listSources();
  return pickAutoSource(sources);
}

interface TranscriptionPayload {
  text: string;
  provider: string;
  model: string;
  language?: string;
  durationSec?: number;
  latencyMs: number;
  segments?: unknown;
  transcriptPath?: string;
}

export async function runRecord(
  opts: RecordOptions,
  ctx: AgentContext
): Promise<void> {
  const config = await loadConfig();

  const durationSec = opts.duration ? Number(opts.duration) : undefined;
  const headless =
    opts.tui === false ||
    durationSec !== undefined ||
    ctx.json ||
    process.stdout.isTTY !== true;

  const outDir = opts.out ?? recordingDirOf(config);
  await mkdir(outDir, { recursive: true });

  const live =
    !headless &&
    opts.transcribe !== false &&
    !opts.legacy &&
    (opts.provider ?? config.provider.default) !== 'local-whisper';

  if (live) {
    await recordLive(opts, ctx, config, outDir);
  } else if (headless) {
    await recordHeadless(opts, ctx, config, outDir, durationSec);
  } else {
    await recordTui(opts, ctx, config, outDir);
  }
}

/** Headless capture: no Ink TUI, records for --duration seconds or until SIGINT. */
async function recordHeadless(
  opts: RecordOptions,
  ctx: AgentContext,
  config: RecmpConfig,
  outDir: string,
  durationSec?: number
): Promise<void> {
  if (opts.mp3)
    ctx.note(pc.yellow('  --mp3 is ignored in headless mode; saving WAV.\n'));

  const filename = generateRecordingName({
    name: opts.name,
    prefix: config.output.namePrefix,
    ext: 'wav',
  });
  const outputPath = buildOutputPath(outDir, filename);

  const factory = await getAudioFactory();
  const capture = factory.create();
  const source = await resolveSource(opts, config, factory);

  try {
    await capture.start({
      source,
      outputPath,
      sampleRate: 16000,
      channels: 1,
      format: 'wav',
    });
  } catch (err: unknown) {
    if (err instanceof RecmpError) throw err;
    throw new RecmpError(
      'AUDIO_START_FAILED',
      `Failed to start recording: ${err instanceof Error ? err.message : String(err)}`,
      3
    );
  }

  ctx.note(
    pc.cyan(
      durationSec !== undefined
        ? `  Recording for ${durationSec}s...\n`
        : '  Recording... press Ctrl+C to stop.\n'
    )
  );

  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      process.off('SIGINT', finish);
      if (timer) clearTimeout(timer);
      resolve();
    };
    const timer =
      durationSec !== undefined ? setTimeout(finish, durationSec * 1000) : null;
    process.on('SIGINT', finish);
  });

  const segment = await capture.stop();
  await capture.dispose().catch(() => {});

  ctx.note(`${pc.green('✓')} Saved: ${segment.path}\n`);

  const transcription = opts.transcribe
    ? await transcribeRecording(segment.path, opts, ctx, config)
    : undefined;

  ctx.ok(
    'record',
    {
      audioPath: segment.path,
      durationSec: segment.durationSec,
      sizeBytes: segment.sizeBytes,
      transcription,
    },
    () => {
      if (transcription) process.stdout.write(`${transcription.text}\n`);
    }
  );
}

/** Interactive Ink TUI path (unchanged behavior). */
async function recordTui(
  opts: RecordOptions,
  ctx: AgentContext,
  config: RecmpConfig,
  outDir: string
): Promise<void> {
  const ext = opts.mp3 ? 'mp3' : 'wav';
  const filename = generateRecordingName({
    name: opts.name,
    prefix: config.output.namePrefix,
    ext,
  });
  const outputPath = buildOutputPath(outDir, filename);

  const sessionId = randomBytes(4).toString('hex');
  const tmpDir = join(tmpdir(), `recmp3-${sessionId}`);
  await mkdir(tmpDir, { recursive: true });

  const factory = await getAudioFactory();
  const capture = factory.create();
  const source = await resolveSource(opts, config, factory);

  const firstSegPath = join(tmpDir, 'segment-0001.wav');
  try {
    await capture.start({
      source,
      outputPath: firstSegPath,
      sampleRate: 16000,
      channels: 1,
      format: 'wav',
    });
  } catch (err: unknown) {
    await rm(tmpDir, { recursive: true, force: true });
    if (err instanceof RecmpError) throw err;
    throw new RecmpError(
      'AUDIO_START_FAILED',
      `Failed to start recording: ${err instanceof Error ? err.message : String(err)}`,
      3
    );
  }

  let result: RecorderResult;
  try {
    result = await runRecorderTUI(
      capture,
      { source, sampleRate: 16000, channels: 1, format: 'wav', tmpDir },
      outputPath
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  if (result.cancelled || !result.outputPath) {
    ctx.note(pc.gray('  Recording cancelled.\n'));
    return;
  }

  process.stdout.write(`\n${pc.green('✓')} Saved: ${result.outputPath}\n`);

  if (opts.transcribe) {
    const transcription = await transcribeRecording(
      result.outputPath,
      opts,
      ctx,
      config
    );
    const shouldPrint = opts.print !== false && config.ui.printOnTranscribe;
    if (shouldPrint) process.stdout.write(`\n${transcription.text}\n\n`);
  }
}

/** Shared transcription step for both record paths. */
async function transcribeRecording(
  audioPath: string,
  opts: RecordOptions,
  ctx: AgentContext,
  config: RecmpConfig
): Promise<TranscriptionPayload> {
  const providerConfig = { ...config };
  if (opts.provider) {
    (providerConfig.provider as { default: string }).default = opts.provider;
  }

  ctx.note(pc.cyan('  Transcribing...\n'));
  // Your own server first, as in the live flow (this path serves --duration,
  // --json and the MCP tool); the cloud provider only if it gives nothing.
  let transcription =
    config.provider.server?.baseUrl && !opts.provider
      ? await viaOwnServer(audioPath, opts, config)
      : undefined;
  if (!transcription) {
    if (providerUploads(providerConfig.provider.default)) {
      await ensureUploadConsent(ctx);
    }
    const provider = await createProvider(providerConfig);
    transcription = await transcribeWithChunking(
      provider,
      {
        audioPath,
        language: opts.lang ?? config.transcription.defaultLanguage,
        responseFormat: 'verbose_json',
      },
      config.transcription.chunking.chunkSeconds
    );
  }

  let transcriptPath: string | undefined;
  if (config.output.saveTranscriptToFile) {
    const { txtPath } = await writeTranscriptFiles(audioPath, transcription);
    transcriptPath = txtPath;
    ctx.note(`${pc.green('✓')} Transcript: ${txtPath}\n`);
  }

  const shouldCopy = opts.copy !== false && config.ui.clipboardOnTranscribe;
  if (shouldCopy) {
    const copied = await copyToClipboard(transcription.text);
    if (copied) ctx.note(pc.gray('  Copied to clipboard.\n'));
  }

  ctx.note(
    pc.gray(
      `  Provider: ${transcription.provider} · Model: ${transcription.model} · ${(transcription.latencyMs / 1000).toFixed(1)}s\n`
    )
  );

  return {
    text: transcription.text,
    provider: transcription.provider,
    model: transcription.model,
    language: transcription.language,
    durationSec: transcription.durationSec,
    latencyMs: transcription.latencyMs,
    segments: transcription.segments,
    transcriptPath,
  };
}

/**
 * Live path: transcribes each phrase while you speak, so the text is ready
 * about a second after you press save; then polish, save and copy.
 */
async function recordLive(
  opts: RecordOptions,
  ctx: AgentContext,
  config: RecmpConfig,
  outDir: string
): Promise<void> {
  const filename = generateRecordingName({
    name: opts.name,
    prefix: config.output.namePrefix,
    ext: 'wav',
  });
  const outputPath = buildOutputPath(outDir, filename);

  const factory = await getAudioFactory();
  const source = await resolveSource(opts, config, factory);
  const endpoints = await buildEndpoints(config, opts.provider);
  if (endpoints.some((e) => e.name !== 'server'))
    await ensureUploadConsent(ctx);

  // System audio is usually a video in any language; the mic is the user.
  const language =
    opts.system && !opts.lang ? undefined : resolveLanguage(opts.lang, config);
  const session = new LiveSession({
    source,
    outputPath,
    endpoints,
    language,
    vocabulary: vocabulary(config),
    partials: config.transcription.partials,
  });
  try {
    await session.start();
  } catch (err) {
    if (err instanceof RecmpError) throw err;
    throw new RecmpError(
      'AUDIO_START_FAILED',
      `Failed to start recording: ${err instanceof Error ? err.message : String(err)}`,
      3
    );
  }

  const polish = await makePolisher(config, opts.raw, language);
  const outcome = await runLiveRecorderTUI(session, {
    sourceLabel: source,
    mode: opts.system ? 'system' : 'mic',
    model: endpoints[0].model.replace(/^.*\//, ''),
    language,
    polish: Boolean(polish),
    willCopy: opts.copy !== false && config.ui.clipboardOnTranscribe,
    onPolish: polish,
    onEarlyText:
      opts.copy !== false && config.ui.clipboardOnTranscribe
        ? (text) => void copyToClipboard(text).catch(() => undefined)
        : undefined,
  });

  if (outcome.cancelled) {
    await rm(outputPath, { force: true }).catch(() => {});
    ctx.note(pc.gray('  Recording cancelled.\n'));
    return;
  }
  const result = outcome.result;
  if (!result)
    throw new RecmpError(
      'TRANSCRIPTION_FAILED',
      outcome.error ?? 'Recording failed',
      4
    );

  let audioPath = result.audioPath;
  if (opts.mp3) {
    const mp3 = audioPath.replace(/\.wav$/, '.mp3');
    await promisify(execFile)(await findFfmpeg(), [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      audioPath,
      '-b:a',
      '128k',
      mp3,
    ]);
    await rm(audioPath, { force: true });
    audioPath = mp3;
  }

  const text = outcome.finalText ?? result.text;
  if (config.output.saveTranscriptToFile) {
    await saveTranscript(audioPath, {
      text,
      raw: result.text,
      polished: Boolean(outcome.polished),
      segments: result.segments,
      language: result.language,
      model: endpoints.map((e) => `${e.name}:${e.model}`).join(' > '),
      durationSec: result.durationSec,
      tailLatencyMs: result.tailLatencyMs,
    });
  }
  const shouldCopy = opts.copy !== false && config.ui.clipboardOnTranscribe;
  if (shouldCopy && text) await copyToClipboard(text);
  const shouldPrint = opts.print !== false && config.ui.printOnTranscribe;
  if (shouldPrint && text) process.stdout.write(`\n${text}\n\n`);
  ctx.note(pc.gray(`  ${audioPath}\n`));
  if (result.errors)
    ctx.note(pc.yellow(`  Some phrases failed: ${result.errors}\n`));
}

async function viaOwnServer(
  audioPath: string,
  opts: RecordOptions,
  config: RecmpConfig
): Promise<TranscriptionResult | undefined> {
  const { buildEndpoints, resolveLanguage, vocabulary } = await import(
    '../live/setup.js'
  );
  const { transcribeFileLive } = await import('../live/session.js');
  const endpoints = (await buildEndpoints(config)).filter(
    (e) => e.name === 'server'
  );
  if (!endpoints.length || endpoints[0].down) return undefined;
  const t0 = Date.now();
  const r = await transcribeFileLive(audioPath, {
    endpoints,
    language: resolveLanguage(opts.lang, config),
    vocabulary: vocabulary(config),
  });
  // A phrase that failed would be a silent hole: let the cloud do it all.
  if (r.errors) return undefined;
  return {
    text: r.text,
    provider: 'server',
    model: endpoints[0].model,
    language: r.language,
    durationSec: r.durationSec,
    latencyMs: Date.now() - t0,
    segments: r.segments.map((g) => ({
      startSec: g.startSec,
      endSec: g.endSec,
      text: g.text,
    })),
    raw: r,
  };
}
