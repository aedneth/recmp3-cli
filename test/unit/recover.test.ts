import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findRecoverable } from '../../src/live/recover.js';
import { repairWavHeader, wavHeader } from '../../src/live/wav.js';

let dir: string;
const wav = (name: string, seconds = 2) =>
  writeFileSync(
    join(dir, name),
    Buffer.concat([wavHeader(0), Buffer.alloc(seconds * 32_000)])
  );

beforeEach(() => {
  // Scratch lives under the cache dir, never the system temp dir.
  const base = join(homedir(), '.cache', 'recmp3-dev', 'tests');
  mkdirSync(base, { recursive: true });
  dir = mkdtempSync(join(base, 'recover-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('findRecoverable', () => {
  it('finds audio without a transcript and skips finished ones', async () => {
    wav('a-2026-12-01_10-00-00.wav');
    wav('b-2026-12-01_11-00-00.wav');
    writeFileSync(join(dir, 'b-2026-12-01_11-00-00.txt'), 'done');
    const r = await findRecoverable(dir);
    expect(r.map((c) => c.stem)).toEqual(['a-2026-12-01_10-00-00']);
    expect(r[0].reason).toBe('no-transcript');
  });

  it('flags a leftover .partial.txt even when audio is tiny', async () => {
    wav('c.wav', 0);
    writeFileSync(join(dir, 'c.partial.txt'), 'hola');
    const r = await findRecoverable(dir);
    expect(r).toHaveLength(1);
    expect(r[0].reason).toBe('interrupted');
    expect(r[0].partialPath).toMatch(/c\.partial\.txt$/);
  });

  it('skips empty audio with no journal', async () => {
    wav('tiny.wav', 0);
    expect(await findRecoverable(dir)).toEqual([]);
  });

  it('reports a journal whose audio is gone', async () => {
    writeFileSync(join(dir, 'gone.partial.txt'), 'texto');
    const r = await findRecoverable(dir);
    expect(r[0]).toMatchObject({ stem: 'gone', reason: 'partial-only' });
    expect(r[0].audioPath).toBeUndefined();
  });

  it('ignores .raw.txt side files when judging a recording', async () => {
    wav('d.wav');
    writeFileSync(join(dir, 'd.raw.txt'), 'raw');
    expect((await findRecoverable(dir)).map((c) => c.stem)).toEqual(['d']);
  });

  it('--last keeps the newest N, oldest first', async () => {
    for (const n of ['r-01', 'r-02', 'r-03']) wav(`${n}.wav`);
    const r = await findRecoverable(dir, { last: 2 });
    expect(r.map((c) => c.stem)).toEqual(['r-02', 'r-03']);
  });

  it('returns [] for a missing directory', async () => {
    expect(await findRecoverable(join(dir, 'nope'))).toEqual([]);
  });
});

describe('repairWavHeader', () => {
  it('patches a stale header from the real file size', async () => {
    wav('x.wav', 3);
    expect(await repairWavHeader(join(dir, 'x.wav'))).toBe(true);
    const h = readFileSync(join(dir, 'x.wav')).subarray(0, 44);
    expect(h.readUInt32LE(40)).toBe(96_000);
    expect(h.readUInt32LE(4)).toBe(96_036);
    expect(await repairWavHeader(join(dir, 'x.wav'))).toBe(false);
  });
});
