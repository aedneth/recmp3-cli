import { existsSync } from 'node:fs';
import { readdir, rename, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import type { RecmpConfig } from '../config/schema.js';
import { transcriptPath } from '../output/filenames.js';
import type { SegmentResult } from './engine.js';
import { polishTranscript } from './polish.js';
import { polishKey, vocabulary } from './setup.js';

/** Writes `<audio>.txt` (final), `<audio>.raw.txt` (Whisper as is) and `<audio>.json`. */
export async function saveTranscript(
  audioPath: string,
  data: {
    text: string;
    raw: string;
    polished: boolean;
    segments: SegmentResult[];
    language?: string;
    model: string;
    durationSec: number;
    tailLatencyMs?: number;
  }
): Promise<string> {
  const txt = transcriptPath(audioPath, 'txt');
  const json = transcriptPath(audioPath, 'json');
  // Re-transcribing never destroys an earlier transcript: it moves to .prev.*
  for (const f of [txt, json]) {
    const prev = f.replace(/\.(txt|json)$/, '.prev.$1');
    if (existsSync(f) && !existsSync(prev)) await rename(f, prev);
  }
  await writeFile(txt, `${data.text}\n`, 'utf-8');
  if (data.polished)
    await writeFile(
      txt.replace(/\.txt$/, '.raw.txt'),
      `${data.raw}\n`,
      'utf-8'
    );
  await writeFile(
    json,
    `${JSON.stringify(
      {
        text: data.text,
        rawText: data.raw,
        polished: data.polished,
        provider: 'live',
        model: data.model,
        language: data.language,
        durationSec: data.durationSec,
        tailLatencyMs: data.tailLatencyMs,
        audioFile: audioPath,
        segments: data.segments.map((s) => ({
          startSec: s.startSec,
          endSec: s.endSec,
          text: s.text,
          endpoint: s.endpoint,
          dropped: s.dropped,
        })),
      },
      null,
      2
    )}\n`,
    'utf-8'
  );
  return txt;
}

/** Returns a polish function, or undefined when polish is off or impossible. */
export async function makePolisher(
  config: RecmpConfig,
  raw: boolean | undefined,
  language?: string
): Promise<((text: string) => Promise<string>) | undefined> {
  if (raw) return undefined;
  // The deterministic vocabulary stage always runs (offline, no key); the LLM
  // stage only when enabled and a key exists.
  const key = config.transcription.polish.enabled
    ? await polishKey()
    : undefined;
  const vocab = vocabulary(config);
  return (text: string) =>
    polishTranscript(text, {
      apiKey: key,
      llm: text.length <= config.transcription.polish.maxChars,
      model: config.transcription.polish.model,
      vocabulary: vocab,
      language,
    });
}

/**
 * Resolve what the user typed to an audio file, from any directory:
 * a path, a recording name with or without extension (rec-2026-…), or "last".
 */
export async function resolveAudioFile(
  input: string,
  recordingDir: string
): Promise<string | null> {
  if (existsSync(input)) return resolve(input);
  if (isAbsolute(input)) return null;
  const files = existsSync(recordingDir)
    ? (await readdir(recordingDir))
        .filter((f) => /\.(wav|mp3|m4a|ogg|flac|webm)$/i.test(f))
        .sort()
    : [];
  if (input === 'last' || input === 'ultimo' || input === 'último') {
    const last = files.at(-1);
    return last ? join(recordingDir, last) : null;
  }
  const stem = basename(input).replace(
    /\.(wav|mp3|m4a|ogg|flac|webm|txt|json)$/i,
    ''
  );
  const hit =
    files.find((f) => f.replace(/\.[^.]+$/, '') === stem) ??
    files.find((f) => f.startsWith(stem));
  return hit ? join(recordingDir, hit) : null;
}
