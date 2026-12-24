import { EnergyVad } from './vad-energy.js';
import { SILERO_WINDOW, SileroVad } from './vad-silero.js';
import { SAMPLE_RATE } from './wav.js';

/**
 * Voice-activity segmenter.
 *
 * Whisper truncates words (notably those ending in accented characters) and skips
 * passages on long-form audio, so the audio is cut at natural pauses into phrases
 * and each one is transcribed on its own. The same cut points drive the live
 * transcript while recording.
 *
 * Speech is detected with Silero VAD v5 (plain TypeScript, see vad-silero.ts); if
 * it cannot load, an energy detector takes over (vad-energy.ts). The cut policy is
 * the same for both:
 *
 *  - a phrase opens when the speech score reaches 0.5 and speech lasts until the
 *    score falls under 0.35 (hysteresis);
 *  - the pause needed to close a phrase shrinks as the phrase grows: none below
 *    `minSec` (only a long idle gap closes it), about 0.7 s at `minSec`, 0.4 s at
 *    `targetSec`, a breath (0.13 s) near `maxSec`;
 *  - at `maxSec` the phrase is cut at the deepest valley of the speech score, and
 *    at the quietest point of that valley;
 *  - silence is not sent: 200 ms are kept before speech and 300 ms after it, and
 *    longer silences inside a phrase are shortened to that padding;
 *  - a phrase with less than `minSpeechMs` of speech is dropped.
 */

/** Level-meter frame used by the recorder: 30 ms at 16 kHz. */
export const FRAME = 480;

/** Analysis window of the detector: 32 ms at 16 kHz. */
const WIN = SILERO_WINDOW;
const WIN_SEC = WIN / SAMPLE_RATE;

const ON = 0.5; // score that starts speech
const OFF = 0.35; // score under which speech ends
const PAUSE_AT_TARGET_SEC = 0.4;
const PAUSE_AT_MAX_SEC = 0.13;

export interface Utterance {
  index: number;
  startSec: number;
  samples: Int16Array;
  /** Seconds of frames judged as speech inside the utterance. */
  speechSec: number;
  /** Same value as `openTag` had while this was the open phrase with all its speech. */
  tag?: string;
  /** Mean dBFS of the speech frames (used to spot near-silent segments). */
  speechDb: number;
  /**
   * Where the utterance ends in the recording. It can be later than
   * `startSec + samples.length / 16000`, because long silences are not kept.
   */
  endSec?: number;
  /** Why it ended: a pause, the length ceiling, or the end of the stream. */
  cut?: 'pause' | 'max' | 'end';
}

export type VadKind = 'silero' | 'energy';

export interface SegmenterOptions {
  /** Detector: `auto` (default) uses Silero and falls back to energy if it cannot load. */
  vad?: 'auto' | VadKind;
  /** No pause closes a phrase shorter than this (only an idle gap of about minSec, 2.5 to 5 s, does). Default 3.5. */
  minSec?: number;
  /** Length a phrase aims for: past it, short pauses are enough to cut. Default minSec + 4. */
  targetSec?: number;
  /** Hard ceiling per phrase. Default 22. */
  maxSec?: number;
  /** Pause that closes a phrase that has just reached `minSec`. Default 700. */
  pauseMs?: number;
  /** Phrases with less speech than this are dropped. Default 250. */
  minSpeechMs?: number;
  /** Audio kept before the first speech of a phrase. Default 200. */
  prerollMs?: number;
  /** Audio kept after the last speech of a phrase. Default 300. */
  tailMs?: number;
}

export function frameDb(frame: Int16Array): number {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
  const rms = Math.sqrt(sum / Math.max(1, frame.length)) / 32768;
  return rms > 0 ? 20 * Math.log10(rms) : -100;
}

interface Win {
  pcm: Int16Array;
  /** Position of the first sample in the recording. */
  at: number;
  score: number;
  db: number;
  speech: boolean;
}

export class Segmenter {
  /** Detector in use. */
  readonly vadKind: VadKind;

  private readonly minSec: number;
  private readonly targetSec: number;
  private readonly maxSec: number;
  private readonly pauseSec: number;
  private readonly idleSec: number;
  private readonly minSpeechWins: number;
  private readonly prerollWins: number;
  private readonly tailWins: number;

  private readonly silero: SileroVad | null = null;
  private readonly energy = new EnergyVad();

  private pending = new Int16Array(0); // samples not yet windowed
  private clock = 0; // samples consumed so far
  private wins: Win[] = []; // the open phrase
  private ring: Win[] = []; // latest silence, not (yet) part of a phrase
  private isOpen = false;
  private inSpeech = false;
  private silenceRun = 0; // windows since the last speech window
  private speechWins = 0; // speech windows in the open phrase
  private index = 0;
  private lastScore = 0;

  constructor(opts: SegmenterOptions = {}) {
    const minSec = Math.max(0, opts.minSec ?? 3.5);
    const maxSec = Math.max(opts.maxSec ?? 22, minSec + 1, 2);
    const target = opts.targetSec ?? minSec + 4;
    this.minSec = minSec;
    this.maxSec = maxSec;
    this.targetSec = Math.min(Math.max(target, minSec), maxSec);
    this.pauseSec = Math.max((opts.pauseMs ?? 700) / 1000, PAUSE_AT_TARGET_SEC);
    // Below minSec only a clear stop closes the phrase: short remarks still come
    // out, but a thinking pause does not split them from what follows.
    this.idleSec = Math.max(this.pauseSec, Math.min(Math.max(minSec, 2.5), 5));
    this.minSpeechWins = Math.max(
      1,
      Math.round((opts.minSpeechMs ?? 250) / 1000 / WIN_SEC)
    );

    this.prerollWins = Math.max(
      1,
      Math.round((opts.prerollMs ?? 200) / 1000 / WIN_SEC)
    );
    this.tailWins = Math.max(
      1,
      Math.round((opts.tailMs ?? 300) / 1000 / WIN_SEC)
    );

    const want = opts.vad ?? 'auto';
    if (want !== 'energy') {
      try {
        this.silero = new SileroVad();
      } catch (err) {
        if (want === 'silero') throw err;
      }
    }
    this.vadKind = this.silero ? 'silero' : 'energy';
  }

  /** Level in dBFS above which the energy detector counts a frame as speech. */
  get threshold(): number {
    return this.energy.thresholdDb;
  }

  get noiseFloorDb(): number {
    return this.energy.noiseFloorDb;
  }

  /** Speech score (0 to 1) of the latest 32 ms window. */
  get speechProb(): number {
    return this.lastScore;
  }

  /** Whether the detector hears speech right now. */
  get speaking(): boolean {
    return this.inSpeech;
  }

  /** Seconds of audio currently buffered in the open utterance. */
  get openSec(): number {
    return this.wins.length * WIN_SEC;
  }

  get openHasSpeech(): boolean {
    return this.speechWins >= this.minSpeechWins;
  }

  /**
   * Identifies the open phrase and how much speech it holds. A preview taken
   * with the same tag as a closed utterance heard exactly the same speech.
   */
  get openTag(): string | undefined {
    return this.wins.length
      ? `${this.wins[0].at}:${this.speechWins}`
      : undefined;
  }

  /** Copy of the open utterance's audio (for live partial transcription). */
  openSamples(): Int16Array {
    return concat(this.wins);
  }

  push(samples: Int16Array): Utterance[] {
    const out: Utterance[] = [];
    let buf = samples;
    if (this.pending.length) {
      buf = new Int16Array(this.pending.length + samples.length);
      buf.set(this.pending);
      buf.set(samples, this.pending.length);
    }
    let off = 0;
    for (; off + WIN <= buf.length; off += WIN) {
      const u = this.pushWindow(buf.slice(off, off + WIN), WIN);
      if (u) out.push(u);
    }
    this.pending = buf.slice(off);
    return out;
  }

  /** Close the open utterance (end of recording, or a pause in capture). */
  flush(): Utterance[] {
    const out: Utterance[] = [];
    if (this.pending.length) {
      const last = new Int16Array(WIN);
      last.set(this.pending);
      const real = this.pending.length;
      this.pending = new Int16Array(0);
      const u = this.pushWindow(last, real);
      if (u) out.push(u);
    }
    if (this.isOpen) {
      const u = this.emit(this.wins.length, 'end');
      if (u) out.push(u);
    }
    // Whatever comes next is not contiguous with this audio.
    this.wins = [];
    this.ring = [];
    this.isOpen = false;
    this.inSpeech = false;
    this.silenceRun = 0;
    this.speechWins = 0;
    this.silero?.reset();
    return out;
  }

  /** Pause that closes a phrase of `len` seconds. */
  private pauseNeeded(len: number): number {
    if (len < this.minSec) return this.idleSec;
    if (len < this.targetSec) {
      const t =
        (len - this.minSec) / Math.max(1e-6, this.targetSec - this.minSec);
      return this.pauseSec + (PAUSE_AT_TARGET_SEC - this.pauseSec) * t;
    }
    const t = Math.min(
      1,
      (len - this.targetSec) / Math.max(1e-6, this.maxSec - this.targetSec)
    );
    return PAUSE_AT_TARGET_SEC + (PAUSE_AT_MAX_SEC - PAUSE_AT_TARGET_SEC) * t;
  }

  /** `real` is how many samples of `pcm` are audio (the last window is zero-padded). */
  private pushWindow(pcm: Int16Array, real: number): Utterance | null {
    const energyScore = this.energy.process(pcm);
    const score = this.silero ? this.silero.process(pcm) : energyScore;
    this.lastScore = score;
    this.inSpeech = this.inSpeech ? score >= OFF : score >= ON;
    const speech = this.inSpeech;
    const win: Win = {
      pcm: real === WIN ? pcm : pcm.subarray(0, real),
      at: this.clock,
      score,
      db: frameDb(pcm),
      speech,
    };
    this.clock += real;

    if (!this.isOpen) {
      if (!speech) {
        this.keepSilence(win);
        return null;
      }
      this.isOpen = true;
      this.silenceRun = 0;
    }

    if (speech) {
      // Speech (re)starts: the kept silence right before it is its pre-roll.
      if (this.ring.length) {
        for (const w of this.ring) this.wins.push(w);
        this.ring = [];
      }
      this.wins.push(win);
      this.speechWins++;
      this.silenceRun = 0;
    } else {
      this.silenceRun++;
      // Keep the tail of the phrase; longer silence is set aside, not sent.
      if (this.silenceRun <= this.tailWins) this.wins.push(win);
      else this.keepSilence(win);
    }

    const len = this.wins.length * WIN_SEC;
    if (!speech && this.silenceRun * WIN_SEC >= this.pauseNeeded(len)) {
      const u = this.emit(this.wins.length, 'pause');
      this.isOpen = false;
      return u;
    }
    if (len >= this.maxSec) return this.emit(this.valley(), 'max');
    return null;
  }

  private keepSilence(win: Win): void {
    this.ring.push(win);
    if (this.ring.length > this.prerollWins) this.ring.shift();
  }

  /**
   * Where to cut a phrase that reached the ceiling with no usable pause: the
   * window with the lowest speech score around it (5-window mean), preferring
   * the quietest one among equals.
   */
  private valley(): number {
    const w = this.wins;
    const n = w.length;
    const lo = Math.max(
      2,
      Math.min(
        n - 3,
        Math.round(Math.max(this.minSec, this.maxSec * 0.4) / WIN_SEC)
      )
    );
    const hi = n - 3;
    let dbMin = Number.POSITIVE_INFINITY;
    let dbMax = Number.NEGATIVE_INFINITY;
    for (let i = lo; i <= hi; i++) {
      if (w[i].db < dbMin) dbMin = w[i].db;
      if (w[i].db > dbMax) dbMax = w[i].db;
    }
    const span = Math.max(1, dbMax - dbMin);
    let best = hi;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let i = lo; i <= hi; i++) {
      const p =
        (w[i - 2].score +
          w[i - 1].score +
          w[i].score +
          w[i + 1].score +
          w[i + 2].score) /
        5;
      const db = (w[i - 1].db + w[i].db + w[i + 1].db) / 3;
      const s = p + (0.15 * (db - dbMin)) / span;
      if (s < bestScore) {
        bestScore = s;
        best = i;
      }
    }
    return best;
  }

  /** Emit windows [0, n) as an utterance and keep the rest as the open phrase. */
  private emit(n: number, why: 'pause' | 'max' | 'end'): Utterance | null {
    const cut = this.wins.splice(0, n);
    // State of what stays open.
    this.speechWins = 0;
    this.silenceRun = 0;
    for (const w of this.wins) {
      if (w.speech) {
        this.speechWins++;
        this.silenceRun = 0;
      } else {
        this.silenceRun++;
      }
    }
    if (this.wins.length && this.speechWins === 0) {
      // Only silence is left: it becomes pre-roll for the next phrase.
      for (const w of this.wins) this.keepSilence(w);
      this.wins = [];
      this.isOpen = false;
    }

    let speech = 0;
    let dbSum = 0;
    for (const w of cut) {
      if (w.speech) {
        speech++;
        dbSum += w.db;
      }
    }
    if (speech < this.minSpeechWins || cut.length === 0) return null;
    const last = cut[cut.length - 1];
    return {
      index: this.index++,
      startSec: cut[0].at / SAMPLE_RATE,
      endSec: (last.at + last.pcm.length) / SAMPLE_RATE,
      samples: concat(cut),
      speechSec: speech * WIN_SEC,
      tag: `${cut[0].at}:${speech}`,
      speechDb: dbSum / speech,
      cut: why,
    };
  }
}

function concat(parts: Win[]): Int16Array {
  let total = 0;
  for (const p of parts) total += p.pcm.length;
  const out = new Int16Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p.pcm, o);
    o += p.pcm.length;
  }
  return out;
}
