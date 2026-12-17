import { type FileHandle, open } from 'node:fs/promises';

export const SAMPLE_RATE = 16000;

/** 44-byte PCM s16le mono WAV header. */
export function wavHeader(dataBytes: number, sampleRate = SAMPLE_RATE): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

/** Encode PCM samples as an in-memory WAV, with optional silence padding on both ends. */
export function encodeWav(samples: Int16Array, padMs = 0): Buffer {
  const pad = Math.round((SAMPLE_RATE * padMs) / 1000);
  const body = Buffer.alloc((samples.length + pad * 2) * 2);
  Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).copy(
    body,
    pad * 2
  );
  return Buffer.concat([wavHeader(body.length), body]);
}

/** Streams PCM to a WAV file on disk, fixing the header sizes on close. */
export class WavFileWriter {
  private fh: FileHandle | null = null;
  private bytes = 0;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(readonly path: string) {}

  async open(): Promise<void> {
    this.fh = await open(this.path, 'w');
    await this.fh.write(wavHeader(0), 0, 44, 0);
  }

  write(samples: Int16Array): void {
    const buf = Buffer.from(
      samples.buffer.slice(
        samples.byteOffset,
        samples.byteOffset + samples.byteLength
      )
    );
    const pos = 44 + this.bytes;
    this.bytes += buf.length;
    this.chain = this.chain.then(() => this.fh?.write(buf, 0, buf.length, pos));
    // Keep the header valid every ~2 s so a freeze or power-off leaves a playable file.
    if (++this.writes % 64 === 0) {
      const bytes = this.bytes;
      this.chain = this.chain.then(() =>
        this.fh?.write(wavHeader(bytes), 0, 44, 0)
      );
    }
  }
  private writes = 0;

  get durationSec(): number {
    return this.bytes / 2 / SAMPLE_RATE;
  }

  get sizeBytes(): number {
    return this.bytes + 44;
  }

  async close(): Promise<void> {
    await this.chain;
    if (!this.fh) return;
    await this.fh.write(wavHeader(this.bytes), 0, 44, 0);
    await this.fh.close();
    this.fh = null;
  }
}

/**
 * Fix the header of a WAV left by a crash or power loss: the header is only
 * refreshed every ~2 s, so its sizes can lag the real data (or be zero). Only
 * touches our own canonical 44-byte-header PCM files. Returns true if patched.
 */
export async function repairWavHeader(path: string): Promise<boolean> {
  const fh = await open(path, 'r+');
  try {
    const { size } = await fh.stat();
    if (size <= 44) return false;
    const head = Buffer.alloc(44);
    await fh.read(head, 0, 44, 0);
    if (
      head.toString('ascii', 0, 4) !== 'RIFF' ||
      head.toString('ascii', 36, 40) !== 'data'
    )
      return false;
    const data = (size - 44) & ~1; // whole 16-bit samples only
    if (head.readUInt32LE(40) === data && head.readUInt32LE(4) === 36 + data)
      return false;
    await fh.write(
      wavHeader(data, head.readUInt32LE(24) || SAMPLE_RATE),
      0,
      44,
      0
    );
    return true;
  } finally {
    await fh.close();
  }
}
