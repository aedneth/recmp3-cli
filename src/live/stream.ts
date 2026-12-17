import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { promisify } from 'node:util';
import { findFfmpeg } from '../audio/ffmpeg.js';
import { AudioCaptureError } from '../errors.js';
import { SAMPLE_RATE } from './wav.js';

const execFileAsync = promisify(execFile);

/** ffmpeg input arguments for a capture source on this platform. */
export function inputArgs(source: string): string[] {
  if (process.platform === 'darwin') {
    return [
      '-f',
      'avfoundation',
      '-i',
      source.startsWith(':') ? source : `:${source}`,
    ];
  }
  if (process.platform === 'win32') {
    return [
      '-f',
      'dshow',
      '-i',
      source.startsWith('audio=') ? source : `audio=${source}`,
    ];
  }
  // fragment_size: ffmpeg's default Pulse fragment made the first PCM arrive
  // ~5 s late (measured), so a 6 s recording held ~1 s of audio.
  return ['-f', 'pulse', '-fragment_size', '2048', '-i', source];
}

/**
 * The monitor of the current default output (what you hear), resolved at run
 * time so it follows headphones / HDMI / Bluetooth switches. Linux only.
 */
export async function systemAudioSource(): Promise<string> {
  if (process.platform !== 'linux') {
    throw new AudioCaptureError(
      '--system is only supported on Linux (PulseAudio/PipeWire). Pass --source with a loopback device instead.'
    );
  }
  try {
    const { stdout } = await execFileAsync('pactl', ['get-default-sink']);
    const sink = stdout.trim();
    if (sink) return `${sink}.monitor`;
  } catch {
    // fall through
  }
  return '@DEFAULT_MONITOR@';
}

/**
 * Captures audio with ffmpeg and emits raw 16 kHz mono s16le PCM chunks:
 * `on('data', (samples: Int16Array) => …)`.
 */
export class PcmStream extends EventEmitter {
  private proc: ChildProcess | null = null;
  private carry: Buffer | null = null;
  private stderr = '';

  async start(source: string): Promise<void> {
    const ffmpeg = await findFfmpeg();
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-fflags',
      'nobuffer',
      ...inputArgs(source),
      '-ac',
      '1',
      '-ar',
      String(SAMPLE_RATE),
      '-f',
      's16le',
      '-acodec',
      'pcm_s16le',
      'pipe:1',
    ];
    const proc = spawn(ffmpeg, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;

    proc.stdout?.on('data', (chunk: Buffer) => {
      let buf = this.carry ? Buffer.concat([this.carry, chunk]) : chunk;
      if (buf.length % 2) {
        this.carry = buf.subarray(buf.length - 1);
        buf = buf.subarray(0, buf.length - 1);
      } else {
        this.carry = null;
      }
      const copy = new Int16Array(buf.length / 2);
      for (let i = 0; i < copy.length; i++) copy[i] = buf.readInt16LE(i * 2);
      this.emit('data', copy);
    });
    proc.stderr?.on('data', (c: Buffer) => {
      this.stderr += c.toString();
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 400);
      proc.once('error', (err) => {
        clearTimeout(timer);
        reject(new AudioCaptureError(`Failed to start ffmpeg: ${err.message}`));
      });
      proc.once('exit', (code) => {
        clearTimeout(timer);
        if (this.proc === proc) {
          this.proc = null;
          reject(
            new AudioCaptureError(
              `ffmpeg exited (${code}) while opening "${source}": ${this.stderr.trim() || 'no output'}`
            )
          );
        }
      });
    });
  }

  /** Stop capture gracefully; resolves once ffmpeg has flushed and exited. */
  async stop(): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    this.proc = null;
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => proc.kill('SIGKILL'), 2000);
      proc.once('close', () => {
        clearTimeout(kill);
        resolve();
      });
      try {
        proc.stdin?.write('q');
        proc.stdin?.end();
      } catch {
        proc.kill('SIGTERM');
      }
    });
  }
}

/** Decode any audio file to 16 kHz mono PCM (used to re-segment existing files). */
export async function decodeFile(path: string): Promise<Int16Array> {
  const ffmpeg = await findFfmpeg();
  const { stdout } = await execFileAsync(
    ffmpeg,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      path,
      '-ac',
      '1',
      '-ar',
      String(SAMPLE_RATE),
      '-f',
      's16le',
      'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: 1024 * 1024 * 1024 }
  );
  const buf = stdout as unknown as Buffer;
  const out = new Int16Array(Math.floor(buf.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(i * 2);
  return out;
}
