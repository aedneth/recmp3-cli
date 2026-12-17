import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pc from 'picocolors';
import type { AgentContext } from '../agent/context.js';
import { readStdinBuffer } from '../agent/stdin.js';
import { loadConfig, recordingDirOf } from '../config/load.js';
import { ensureUploadConsent } from '../consent.js';
import { InputError } from '../errors.js';
import {
  makePolisher,
  resolveAudioFile,
  saveTranscript,
} from '../live/finalize.js';
import { transcribeFileLive } from '../live/session.js';
import { buildEndpoints, resolveLanguage, vocabulary } from '../live/setup.js';
import { copyToClipboard } from '../output/clipboard.js';
import { writeTranscriptFiles } from '../output/writer.js';
import { transcribeWithChunking } from '../transcription/chunking.js';
import { createProvider, providerUploads } from '../transcription/registry.js';

export interface TranscribeOptions {
  provider?: string;
  lang?: string;
  copy?: boolean;
  raw?: boolean;
  legacy?: boolean;
}

export async function runTranscribe(
  audioFile: string,
  opts: TranscribeOptions,
  ctx: AgentContext
): Promise<void> {
  // Resolve the input path; "-" streams audio from stdin into a temp file.
  let path = audioFile;
  let sourceName = audioFile;
  let tmpFromStdin: string | null = null;
  if (audioFile === '-') {
    const buf = await readStdinBuffer();
    if (buf.length === 0) throw new InputError('No audio received on stdin.');
    const dir = await mkdtemp(join(tmpdir(), 'recmp3-stdin-'));
    tmpFromStdin = join(dir, 'input.wav');
    await writeFile(tmpFromStdin, buf);
    path = tmpFromStdin;
  } else {
    const cfg = await loadConfig();
    const found = await resolveAudioFile(audioFile, recordingDirOf(cfg));
    if (!found) {
      throw new InputError(
        `File not found: ${audioFile} (looked here and in ${cfg.output.recordingDir}; try "last")`
      );
    }
    path = found;
    sourceName = found;
  }

  try {
    const config = await loadConfig();
    if (
      !opts.legacy &&
      (opts.provider ?? config.provider.default) !== 'local-whisper'
    ) {
      await transcribeLiveFile(path, Boolean(tmpFromStdin), opts, ctx);
      return;
    }
    if (opts.provider) {
      (config.provider as { default: string }).default = opts.provider;
    }

    if (providerUploads(config.provider.default)) {
      await ensureUploadConsent(ctx);
    }

    const provider = await createProvider(config);

    ctx.note(pc.cyan(`  Transcribing with ${provider.name}...\n`));

    const result = await transcribeWithChunking(
      provider,
      {
        audioPath: path,
        language: opts.lang ?? config.transcription.defaultLanguage,
        responseFormat: 'verbose_json',
      },
      config.transcription.chunking.chunkSeconds
    );

    let transcriptPath: string | undefined;
    // Persist transcript only for real on-disk inputs (not piped stdin).
    if (config.output.saveTranscriptToFile && !tmpFromStdin) {
      const { txtPath } = await writeTranscriptFiles(sourceName, result);
      transcriptPath = txtPath;
      ctx.note(`${pc.green('✓')} Transcript saved: ${txtPath}\n`);
    }

    if (opts.copy) {
      const copied = await copyToClipboard(result.text);
      if (copied) ctx.note(pc.gray('  Copied to clipboard.\n'));
    }

    ctx.note(
      pc.gray(
        `  ${provider.name} · ${result.model} · ${(result.latencyMs / 1000).toFixed(1)}s\n`
      )
    );

    ctx.ok(
      'transcribe',
      {
        text: result.text,
        provider: result.provider,
        model: result.model,
        language: result.language,
        durationSec: result.durationSec,
        latencyMs: result.latencyMs,
        segments: result.segments,
        transcriptPath,
      },
      // Human mode: transcript text on stdout (pipeable), nothing else.
      () => process.stdout.write(`${result.text}\n`)
    );
  } finally {
    if (tmpFromStdin) {
      await rm(join(tmpFromStdin, '..'), {
        recursive: true,
        force: true,
      }).catch(() => {});
    }
  }
}

/** Phrase-by-phrase transcription of a file (no long-form truncation), then polish. */
async function transcribeLiveFile(
  path: string,
  fromStdin: boolean,
  opts: TranscribeOptions,
  ctx: AgentContext
): Promise<void> {
  const config = await loadConfig();
  const endpoints = await buildEndpoints(config, opts.provider);
  if (endpoints.some((e) => e.name !== 'server'))
    await ensureUploadConsent(ctx);
  const language = resolveLanguage(opts.lang, config);
  const t0 = Date.now();
  ctx.note(pc.cyan(`  Transcribing ${path}\n`));
  const r = await transcribeFileLive(
    path,
    { endpoints, language, vocabulary: vocabulary(config) },
    (done, total) => {
      if (!ctx.quiet && process.stderr.isTTY)
        process.stderr.write(`\r  ${done}/${total} phrases`);
    }
  );
  if (process.stderr.isTTY && !ctx.quiet) process.stderr.write('\r\x1b[K');
  const polish = await makePolisher(config, opts.raw, r.language);
  const text = polish ? await polish(r.text) : r.text;
  const polished = text !== r.text;

  let transcriptPath: string | undefined;
  if (config.output.saveTranscriptToFile && !fromStdin) {
    transcriptPath = await saveTranscript(path, {
      text,
      raw: r.text,
      polished,
      segments: r.segments,
      language: r.language,
      model: endpoints.map((e) => `${e.name}:${e.model}`).join(' > '),
      durationSec: r.durationSec,
    });
    ctx.note(`${pc.green('✓')} Transcript saved: ${transcriptPath}\n`);
  }
  // Copy by default (the daily flow); --no-copy opts out.
  if (opts.copy !== false && config.ui.clipboardOnTranscribe && text) {
    if (await copyToClipboard(text))
      ctx.note(pc.gray('  Copied to clipboard.\n'));
  }
  ctx.note(
    pc.gray(
      `  ${r.segments.length} phrases · ${((Date.now() - t0) / 1000).toFixed(1)}s${polished ? ' · polished' : ''}\n`
    )
  );
  ctx.ok(
    'transcribe',
    {
      text,
      rawText: r.text,
      polished,
      language: r.language,
      durationSec: r.durationSec,
      segments: r.segments,
      transcriptPath,
    },
    () => process.stdout.write(`${text}\n`)
  );
}
