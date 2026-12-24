import { EventEmitter } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import {
  type Endpoint,
  LiveTranscriber,
  type SegmentResult,
} from './engine.js';
import { FRAME, Segmenter, frameDb } from './segmenter.js';
import { segmenterOptions } from './setup.js';
import { PcmStream, decodeFile } from './stream.js';
import { SAMPLE_RATE, WavFileWriter } from './wav.js';

export interface SessionOptions {
  source: string;
  outputPath: string;
  endpoints: Endpoint[];
  language?: string;
  vocabulary: string[];
  /** Live preview of the utterance still being spoken. */
  partials?: boolean;
}

export interface SessionResult {
  audioPath: string;
  durationSec: number;
  sizeBytes: number;
  text: string;
  segments: SegmentResult[];
  language?: string;
  /** Time from "stop" to final text. */
  tailLatencyMs: number;
  errors?: string;
}

/**
 * One recording: microphone/system audio → WAV on disk + utterances transcribed
 * while you speak. Emits `level` (~33/s) and `update` (transcript changed).
 */
export class LiveSession extends EventEmitter {
  readonly stream = new PcmStream();
  readonly segmenter: Segmenter;
  readonly transcriber: LiveTranscriber;
  readonly writer: WavFileWriter;
  paused = false;
  /** Rolling per-frame dBFS history for the waveform (newest last). */
  readonly levels: number[] = [];
  /** Per-frame "voice detected" flags aligned with `levels` (from the VAD). */
  readonly voiced: boolean[] = [];
  peakDb = -100;
  /** Share of samples at full scale over the last ~2 s (0..1). */
  clipRatio = 0;
  private clipped = 0;
  private counted = 0;
  private lastPartialAt = 0;
  private lastPreviewTag?: string;
  /** A Cohere server answers in ~0.3 s: previews can come about every 0.8 s. */
  private readonly previewEveryMs: number;
  private readonly fast: boolean;
  private readonly previewAfterSec: number;
  private silentSince = Date.now();
  private stopped = false;

  constructor(private opts: SessionOptions) {
    super();
    this.writer = new WavFileWriter(opts.outputPath);
    const fast = opts.endpoints[0]?.kind === 'cohere';
    this.fast = fast;
    this.previewEveryMs = fast ? 800 : 2500;
    this.previewAfterSec = fast ? 0.8 : 1.5;
    this.segmenter = new Segmenter(segmenterOptions(opts.endpoints));
    this.transcriber = new LiveTranscriber({
      endpoints: opts.endpoints,
      language: opts.language,
      vocabulary: opts.vocabulary,
    });
    this.transcriber.on('update', () => {
      this.emit('update');
      this.journal();
    });
    this.transcriber.on('error', () => {});
  }

  private journalTimer: NodeJS.Timeout | null = null;
  /** Path of the running transcript, rewritten as phrases land (survives a freeze). */
  get journalPath(): string {
    return this.opts.outputPath.replace(/\.wav$/, '.partial.txt');
  }

  private journal(): void {
    if (this.journalTimer) return;
    this.journalTimer = setTimeout(() => {
      this.journalTimer = null;
      const text = this.transcriber.committedText();
      if (text) writeFileSync(this.journalPath, `${text}\n`);
    }, 500);
  }

  get elapsedSec(): number {
    return this.writer.durationSec;
  }

  /** Seconds with no signal at all (wrong source, muted mic, nothing playing). */
  get silentForSec(): number {
    return (Date.now() - this.silentSince) / 1000;
  }

  async start(): Promise<void> {
    await this.writer.open();
    this.stream.on('data', (s: Int16Array) => this.onPcm(s));
    await this.stream.start(this.opts.source);
  }

  pause(): void {
    this.paused = true;
    // Close the open utterance so it is transcribed while paused.
    for (const u of this.segmenter.flush()) this.transcriber.add(u);
  }

  resume(): void {
    this.paused = false;
  }

  private onPcm(samples: Int16Array): void {
    if (this.stopped || this.paused) return;
    this.writer.write(samples);

    for (let o = 0; o + FRAME <= samples.length; o += FRAME) {
      const db = frameDb(samples.subarray(o, o + FRAME));
      this.levels.push(db);
      this.voiced.push(this.segmenter.speaking);
      if (db > this.peakDb) this.peakDb = db;
      if (db > -70) this.silentSince = Date.now();
    }
    if (this.levels.length > 600) {
      this.levels.splice(0, this.levels.length - 600);
      this.voiced.splice(0, this.voiced.length - 600);
    }
    this.peakDb -= 0.5; // slow peak decay
    // Clipping is about samples at full scale, not loudness: RMS over 30 ms
    // never reached -1 dB even on recordings with half their samples clipped.
    for (let i = 0; i < samples.length; i++) {
      const v = samples[i];
      if (v >= 32_000 || v <= -32_000) this.clipped++;
    }
    this.counted += samples.length;
    if (this.counted >= 32_000) {
      this.clipRatio = this.clipped / this.counted;
      this.clipped = 0;
      this.counted = 0;
    }

    for (const u of this.segmenter.push(samples)) this.transcriber.add(u);

    const tag = this.segmenter.openTag;
    // When the voice stops, preview at once: if the pause then closes the
    // phrase, that preview is its final and no second request is needed.
    const pauseStarted =
      this.fast && !this.segmenter.speaking && tag !== this.lastPreviewTag;
    if (
      this.opts.partials &&
      this.segmenter.openHasSpeech &&
      this.segmenter.openSec >= this.previewAfterSec &&
      (pauseStarted || Date.now() - this.lastPartialAt > this.previewEveryMs) &&
      this.transcriber.previewOpen(this.segmenter.openSamples(), tag)
    ) {
      this.lastPartialAt = Date.now();
      this.lastPreviewTag = tag;
    }
    this.emit('level');
  }

  /** Stop capture, transcribe what is left, and return the full result. */
  async finish(): Promise<SessionResult> {
    await this.stream.stop();
    this.stopped = true;
    const t0 = Date.now();
    for (const u of this.segmenter.flush()) this.transcriber.add(u);
    await this.writer.close();
    await this.transcriber.drain();
    await this.transcriber.retryFailed();
    const segments = this.transcriber.segments();
    if (this.journalTimer) clearTimeout(this.journalTimer);
    rmSync(this.journalPath, { force: true });
    return {
      audioPath: this.opts.outputPath,
      durationSec: this.writer.durationSec,
      sizeBytes: this.writer.sizeBytes,
      text: this.transcriber.committedText(),
      segments,
      language: this.transcriber.language,
      tailLatencyMs: Date.now() - t0,
      errors: this.transcriber.lastError,
    };
  }

  /** Abort: stop capture, keep nothing pending. */
  async cancel(): Promise<void> {
    this.stopped = true;
    await this.stream.stop();
    await this.writer.close();
  }
}

/** Transcribe an existing file with the same utterance pipeline. */
export async function transcribeFileLive(
  path: string,
  opts: Omit<SessionOptions, 'source' | 'outputPath' | 'partials'>,
  onProgress?: (done: number, total: number) => void
): Promise<{
  text: string;
  segments: SegmentResult[];
  language?: string;
  durationSec: number;
  errors?: string;
}> {
  const pcm = await decodeFile(path);
  if (opts.endpoints[0]?.kind === 'cohere') {
    // Cohere splits long audio at quiet points itself: skip the local VAD
    // (8 of 17 s on a 191 s file, 24-12) and send pieces of up to 5 min.
    const cohere = opts.endpoints.filter((e) => e.kind === 'cohere');
    const r = await transcribePieces(
      pcm,
      { ...opts, endpoints: cohere },
      onProgress
    );
    if (!r.errors) return r;
  }
  const seg = new Segmenter(segmenterOptions(opts.endpoints, 'file'));
  const tr = new LiveTranscriber({
    endpoints: opts.endpoints,
    language: opts.language,
    vocabulary: opts.vocabulary,
  });
  tr.on('error', () => {});
  const step = SAMPLE_RATE; // feed 1 s at a time
  for (let o = 0; o < pcm.length; o += step) {
    for (const u of seg.push(pcm.subarray(o, o + step))) tr.add(u);
  }
  for (const u of seg.flush()) tr.add(u);
  tr.on('update', () => onProgress?.(tr.segments().length, tr.segmentCount));
  await tr.drain();
  await tr.retryFailed();
  return {
    text: tr.committedText(),
    segments: tr.segments(),
    language: tr.language,
    durationSec: pcm.length / SAMPLE_RATE,
    errors: tr.lastError,
  };
}

/** Cuts at the quietest 100 ms inside the last 20 s before each limit. */
export function splitAtQuiet(
  pcm: Int16Array,
  maxSamples: number
): Int16Array[] {
  const out: Int16Array[] = [];
  const win = SAMPLE_RATE / 10;
  let start = 0;
  while (pcm.length - start > maxSamples) {
    const hi = start + maxSamples;
    const lo = Math.max(start + win, hi - 20 * SAMPLE_RATE);
    let best = hi;
    let bestE = Number.POSITIVE_INFINITY;
    for (let o = lo; o + win <= hi; o += win) {
      let e = 0;
      for (let i = o; i < o + win; i += 4) e += Math.abs(pcm[i]);
      if (e < bestE) {
        bestE = e;
        best = o + win / 2;
      }
    }
    out.push(pcm.subarray(start, best));
    start = best;
  }
  out.push(pcm.subarray(start));
  return out;
}

async function transcribePieces(
  pcm: Int16Array,
  opts: Omit<SessionOptions, 'source' | 'outputPath' | 'partials'>,
  onProgress?: (done: number, total: number) => void
) {
  const tr = new LiveTranscriber({
    endpoints: opts.endpoints,
    language: opts.language,
    vocabulary: opts.vocabulary,
    // The server runs one at a time: parallel 5-min pieces only time out.
    concurrency: 1,
  });
  tr.on('error', () => {});
  let at = 0;
  for (const [index, samples] of splitAtQuiet(
    pcm,
    300 * SAMPLE_RATE
  ).entries()) {
    const sec = samples.length / SAMPLE_RATE;
    tr.add({
      index,
      startSec: at,
      endSec: at + sec,
      samples,
      speechSec: sec,
      speechDb: 0,
    });
    at += sec;
  }
  tr.on('update', () => onProgress?.(tr.segments().length, tr.segmentCount));
  await tr.drain();
  await tr.retryFailed();
  return {
    text: tr.committedText(),
    segments: tr.segments(),
    language: tr.language,
    durationSec: pcm.length / SAMPLE_RATE,
    errors: tr.lastError,
  };
}
