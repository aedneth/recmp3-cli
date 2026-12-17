import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

export type RecoverReason =
  /** Audio with no transcript at all. */
  | 'no-transcript'
  /** A leftover journal (.partial.txt): the session was interrupted. */
  | 'interrupted'
  /** A journal whose audio is gone: promote it to a transcript. */
  | 'partial-only';

export interface RecoverCandidate {
  stem: string;
  /** Audio path; absent for `partial-only`. */
  audioPath?: string;
  partialPath?: string;
  reason: RecoverReason;
  sizeBytes: number;
}

const AUDIO = /\.(wav|mp3|m4a|ogg|flac|webm)$/i;
/** Below this the file holds < 0.5 s of 16 kHz mono audio: nothing to recover. */
export const MIN_AUDIO_BYTES = 44 + 16_000;

/**
 * Recordings that need (re)transcribing: audio with no `.txt`, or a leftover
 * `.partial.txt`. Sorted oldest to newest by name (names embed the timestamp);
 * `last` keeps only the newest N.
 */
export async function findRecoverable(
  dir: string,
  opts: { last?: number } = {}
): Promise<RecoverCandidate[]> {
  if (!existsSync(dir)) return [];
  const names = await readdir(dir);
  const set = new Set(names);
  const out: RecoverCandidate[] = [];
  const seen = new Set<string>();

  for (const f of names.filter((n) => AUDIO.test(n)).sort()) {
    const stem = f.replace(AUDIO, '');
    if (seen.has(stem)) continue; // a .wav and its .mp3 are one recording
    seen.add(stem);
    const size = (await stat(join(dir, f))).size;
    const hasTxt = set.has(`${stem}.txt`);
    const hasPartial = set.has(`${stem}.partial.txt`);
    if (hasTxt && !hasPartial) continue;
    if (size < MIN_AUDIO_BYTES && !hasPartial) continue;
    out.push({
      stem,
      audioPath: join(dir, f),
      partialPath: hasPartial ? join(dir, `${stem}.partial.txt`) : undefined,
      reason: hasPartial ? 'interrupted' : 'no-transcript',
      sizeBytes: size,
    });
  }

  for (const f of names.filter((n) => n.endsWith('.partial.txt')).sort()) {
    const stem = f.replace(/\.partial\.txt$/, '');
    if (seen.has(stem) || set.has(`${stem}.txt`)) continue;
    out.push({
      stem,
      partialPath: join(dir, f),
      reason: 'partial-only',
      sizeBytes: (await stat(join(dir, f))).size,
    });
  }

  out.sort((a, b) => a.stem.localeCompare(b.stem));
  return opts.last && opts.last > 0 ? out.slice(-opts.last) : out;
}
