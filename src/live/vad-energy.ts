/**
 * Energy voice-activity detector: the fallback when the neural detector cannot load,
 * and the source of the level figures the recorder shows (noise floor, threshold).
 *
 * Improvements over a plain RMS gate:
 *  - a 100 Hz high-pass first, so DC offset and rumble do not count as signal;
 *  - the threshold follows the noise floor (a low percentile of the last ~8 s),
 *    with no fixed ceiling, so it still works when the input gain is very high;
 *  - the score is continuous, so the segmenter applies the same hysteresis and
 *    valley search it uses with the neural detector.
 *
 * It cannot tell speech from other sounds: steady music or a saturated microphone
 * read as speech. That is what the neural detector is for.
 */

const SAMPLE_RATE = 16000;
/** One-pole high-pass coefficient for a 100 Hz corner. */
const HP = Math.exp((-2 * Math.PI * 100) / SAMPLE_RATE);
const HISTORY = 250; // frames of 32 ms ≈ 8 s
const FLOOR_PERCENTILE = 0.1;
/** dB above the noise floor where the score crosses 0.5. */
const MARGIN_DB = 8;
/** Width of the score's transition (dB per logistic unit). */
const SLOPE_DB = 2.5;
/** Below this the frame is digital silence, whatever the floor says. */
const SILENCE_DB = -66;
const MIN_FLOOR_DB = -62;
const MAX_THRESHOLD_DB = -4;

export class EnergyVad {
  private prevIn = 0;
  private prevOut = 0;
  private history: number[] = [];
  private floor = -60;
  /** High-passed level of the last frame, dBFS. */
  lastDb = -100;

  reset(): void {
    this.prevIn = 0;
    this.prevOut = 0;
    this.history = [];
    this.floor = -60;
    this.lastDb = -100;
  }

  /** Noise floor in dBFS (after the high-pass). */
  get noiseFloorDb(): number {
    return this.floor;
  }

  /** Level in dBFS above which a frame scores as speech. */
  get thresholdDb(): number {
    return Math.min(
      Math.max(this.floor, MIN_FLOOR_DB) + MARGIN_DB,
      MAX_THRESHOLD_DB
    );
  }

  /** Speech score (0 to 1) of one frame of 16-bit PCM. */
  process(frame: ArrayLike<number>): number {
    let sum = 0;
    let x1 = this.prevIn;
    let y1 = this.prevOut;
    const n = frame.length;
    for (let i = 0; i < n; i++) {
      const x = frame[i];
      const y = HP * (y1 + x - x1);
      x1 = x;
      y1 = y;
      sum += y * y;
    }
    this.prevIn = x1;
    this.prevOut = y1;
    const rms = Math.sqrt(sum / Math.max(1, n)) / 32768;
    const db = rms > 1e-5 ? 20 * Math.log10(rms) : -100;
    this.lastDb = db;

    const h = this.history;
    h.push(db);
    if (h.length > HISTORY) h.shift();
    if (h.length % 8 === 0 || h.length < 16) {
      const sorted = [...h].sort((a, b) => a - b);
      this.floor = sorted[Math.floor(sorted.length * FLOOR_PERCENTILE)];
    }
    if (db < SILENCE_DB) return 0;
    return 1 / (1 + Math.exp(-(db - this.thresholdDb) / SLOPE_DB));
  }
}
