import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

/** Expands a leading `~/` and makes the path absolute. */
export const home = (p: string): string =>
  resolve(p.replace(/^~(?=\/)/, homedir()));

/** Reads a 16 kHz mono 16-bit WAV (what recmp3 records) into samples. */
export function readWav(path: string): Int16Array {
  const b = readFileSync(path);
  if (
    b.toString('ascii', 0, 4) !== 'RIFF' ||
    b.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new Error(`${path}: not a WAV file`);
  }
  let off = 12;
  let rate = 0;
  let channels = 0;
  let bits = 0;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      channels = b.readUInt16LE(off + 10);
      rate = b.readUInt32LE(off + 12);
      bits = b.readUInt16LE(off + 22);
    } else if (id === 'data') {
      if (rate !== 16000 || channels !== 1 || bits !== 16) {
        throw new Error(
          `${path}: expected 16 kHz mono 16-bit, got ${rate} Hz, ${channels} ch, ${bits} bit`
        );
      }
      const start = off + 8;
      // A recording cut short by a crash can carry a wrong size: trust the file length.
      const end = size > 0 ? Math.min(b.length, start + size) : b.length;
      const n = Math.floor((end - start) / 2);
      const out = new Int16Array(n);
      for (let i = 0; i < n; i++) out[i] = b.readInt16LE(start + i * 2);
      return out;
    }
    off += 8 + size + (size & 1);
  }
  throw new Error(`${path}: no data chunk`);
}

export const pct = (values: number[], p: number): number => {
  if (!values.length) return Number.NaN;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
};

export const f1 = (x: number): string =>
  Number.isFinite(x) ? x.toFixed(1) : 'n/a';
