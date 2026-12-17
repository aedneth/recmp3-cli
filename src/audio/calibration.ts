import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PcmStream } from '../live/stream.js';

const execFileAsync = promisify(execFile);

/** Frame length for the noise-floor estimate (30 ms at 16 kHz). */
const FRAME = 480;
/** A sample this close to full scale counts as clipped. */
const CLIP_LEVEL = 32_700;

export const CLIPPING_LIMIT_PCT = 0.5;
export const NOISE_FLOOR_LIMIT_DB = -35;
/** Where speech peaks should land after calibration. */
export const TARGET_PEAK_DB = -6;
/** Speech must stand this far above the floor for a calibration to be trusted. */
export const MIN_SPEECH_ABOVE_FLOOR_DB = 15;

export interface LevelStats {
  seconds: number;
  /** Highest sample, dBFS. */
  peakDb: number;
  /** 10th percentile of 30 ms frame RMS, dBFS: what the room sounds like between sounds. */
  noiseFloorDb: number;
  /** Overall RMS, dBFS. */
  rmsDb: number;
  /** Percent of samples at (or next to) full scale. */
  clippingPct: number;
}

const toDb = (linear: number): number =>
  linear > 0 ? 20 * Math.log10(linear) : -100;

/** Peak, noise floor, RMS and clipping of 16 kHz mono s16 samples. */
export function analyzeLevels(pcm: Int16Array): LevelStats {
  if (pcm.length === 0)
    return {
      seconds: 0,
      peakDb: -100,
      noiseFloorDb: -100,
      rmsDb: -100,
      clippingPct: 0,
    };
  let peak = 0;
  let clipped = 0;
  let sumSq = 0;
  for (let i = 0; i < pcm.length; i++) {
    const a = Math.abs(pcm[i]);
    if (a > peak) peak = a;
    if (a >= CLIP_LEVEL) clipped++;
    sumSq += pcm[i] * pcm[i];
  }
  const frames: number[] = [];
  for (let o = 0; o + FRAME <= pcm.length; o += FRAME) {
    let s = 0;
    for (let i = o; i < o + FRAME; i++) s += pcm[i] * pcm[i];
    frames.push(toDb(Math.sqrt(s / FRAME) / 32768));
  }
  frames.sort((a, b) => a - b);
  const floor = frames.length
    ? frames[Math.floor((frames.length - 1) * 0.1)]
    : toDb(Math.sqrt(sumSq / pcm.length) / 32768);
  return {
    seconds: pcm.length / 16_000,
    peakDb: toDb(peak / 32768),
    noiseFloorDb: floor,
    rmsDb: toDb(Math.sqrt(sumSq / pcm.length) / 32768),
    clippingPct: (clipped / pcm.length) * 100,
  };
}

export interface Advice {
  level: 'ok' | 'warn';
  problems: string[];
}

/** What is wrong with a 3 s sample, judged by the plan's thresholds. */
export function judge(stats: LevelStats): Advice {
  const problems: string[] = [];
  if (stats.clippingPct > CLIPPING_LIMIT_PCT)
    problems.push(
      `clipping ${stats.clippingPct.toFixed(1)} % (limit ${CLIPPING_LIMIT_PCT} %): the input is too hot`
    );
  if (stats.noiseFloorDb > NOISE_FLOOR_LIMIT_DB)
    problems.push(
      `noise floor ${stats.noiseFloorDb.toFixed(0)} dBFS (limit ${NOISE_FLOOR_LIMIT_DB}): too much gain or a noisy room`
    );
  return { level: problems.length ? 'warn' : 'ok', problems };
}

/**
 * PulseAudio/PipeWire percentages are cubic-root of linear amplitude
 * (50 % = -18 dB), so a gain change of `deltaDb` scales the percent by
 * 10^(delta/60).
 */
export function scalePct(currentPct: number, deltaDb: number): number {
  return currentPct * 10 ** (deltaDb / 60);
}

/**
 * Clipped samples hide how hot the signal really was, so the true peak is
 * estimated above full scale: 6 dB for a little clipping, up to 24 dB when a
 * quarter of the samples are flat-topped. A re-run refines it.
 */
export function clipOvershootDb(clippingPct: number): number {
  if (clippingPct <= CLIPPING_LIMIT_PCT) return 0;
  return Math.max(6, Math.min(24, 6 + clippingPct * 0.8));
}

/** Suggested source volume to bring clipping/noise under control; null if fine. */
export function suggestLowerPct(
  stats: LevelStats,
  currentPct: number
): number | null {
  const hot =
    stats.clippingPct > CLIPPING_LIMIT_PCT ||
    stats.noiseFloorDb > NOISE_FLOOR_LIMIT_DB;
  if (!hot) return null;
  // Never cut less than 6 dB or more than 30 dB in one step.
  const cut =
    stats.peakDb + clipOvershootDb(stats.clippingPct) - TARGET_PEAK_DB;
  return clampPct(scalePct(currentPct, -Math.max(6, Math.min(30, cut))));
}

export interface CalibrationPlan {
  ok: boolean;
  reason?: string;
  /** New source volume in percent (PulseAudio scale). */
  volumePct?: number;
  deltaDb?: number;
  /** Predicted speech peak after the change. */
  predictedPeakDb?: number;
}

/**
 * From a recording of the user speaking, the source volume that puts speech
 * peaks near `targetDb`. Refuses when there is no clear speech over the floor.
 * Volume never goes above `max(100, current)`: more than that is OS-level boost.
 */
export function planCalibration(
  stats: LevelStats,
  currentPct: number,
  targetDb = TARGET_PEAK_DB
): CalibrationPlan {
  // A clipping signal is plainly there; only a quiet one needs the speech check.
  if (
    stats.clippingPct <= CLIPPING_LIMIT_PCT &&
    stats.peakDb - stats.noiseFloorDb < MIN_SPEECH_ABOVE_FLOOR_DB
  )
    return {
      ok: false,
      reason: `no clear speech: peak ${stats.peakDb.toFixed(0)} dBFS is only ${(stats.peakDb - stats.noiseFloorDb).toFixed(0)} dB above the noise floor (need ${MIN_SPEECH_ABOVE_FLOOR_DB}). Speak louder, closer, and check the mic is not muted.`,
    };
  // Clipped audio understates the true peak.
  const peak = stats.peakDb + clipOvershootDb(stats.clippingPct);
  const deltaDb = targetDb - peak;
  const volumePct = clampPct(
    scalePct(currentPct, deltaDb),
    Math.max(100, currentPct)
  );
  const appliedDb = 60 * Math.log10(volumePct / currentPct);
  return {
    ok: true,
    volumePct,
    deltaDb: appliedDb,
    predictedPeakDb: peak + appliedDb,
  };
}

function clampPct(p: number, max = 100): number {
  return Math.round(Math.max(1, Math.min(max, p)));
}

/** Records `seconds` from a source (ffmpeg PCM path) and returns the samples. */
export async function recordSample(
  source: string,
  seconds: number
): Promise<Int16Array> {
  const stream = new PcmStream();
  const chunks: Int16Array[] = [];
  stream.on('data', (s: Int16Array) => chunks.push(s));
  await stream.start(source);
  await new Promise((r) => setTimeout(r, seconds * 1000));
  await stream.stop();
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const all = new Int16Array(total);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.length;
  }
  // Drop the first 0.25 s: device start-up pops.
  return all.subarray(Math.min(all.length, 4000));
}

export interface PulseVolume {
  source: string;
  pct: number;
  db: number | null;
  muted: boolean;
}

/** Parse `pactl get-source-volume` output (first channel). */
export function parsePulseVolume(
  out: string
): { pct: number; db: number | null } | null {
  const m = out.match(/(\d+)%\s*\/\s*(-?[\d.]+|-inf)\s*dB/);
  if (!m) return null;
  return { pct: Number(m[1]), db: m[2] === '-inf' ? null : Number(m[2]) };
}

/** The Pulse source name behind a recmp3 source value ("default", a name…). */
export async function pulseSourceName(source: string): Promise<string | null> {
  if (process.platform !== 'linux') return null;
  if (source === 'default' || source === '@DEFAULT_SOURCE@' || !source) {
    try {
      const { stdout } = await execFileAsync('pactl', ['get-default-source']);
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }
  return source;
}

/** Current Pulse/PipeWire volume of a source (Linux), or null when unavailable. */
export async function getPulseVolume(
  source: string
): Promise<PulseVolume | null> {
  const name = await pulseSourceName(source);
  if (!name) return null;
  try {
    const { stdout } = await execFileAsync('pactl', [
      'get-source-volume',
      name,
    ]);
    const v = parsePulseVolume(stdout);
    if (!v) return null;
    let muted = false;
    try {
      const m = await execFileAsync('pactl', ['get-source-mute', name]);
      muted = /yes/i.test(m.stdout);
    } catch {
      // mute state is informational
    }
    return { source: name, ...v, muted };
  } catch {
    return null;
  }
}

/** Set the volume of exactly this source; other devices are untouched. */
export async function setPulseVolume(
  source: string,
  pct: number
): Promise<void> {
  await execFileAsync('pactl', ['set-source-volume', source, `${pct}%`]);
}
