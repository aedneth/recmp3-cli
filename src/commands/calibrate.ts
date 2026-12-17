import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import pc from 'picocolors';
import type { AgentContext } from '../agent/context.js';
import {
  TARGET_PEAK_DB,
  analyzeLevels,
  getPulseVolume,
  planCalibration,
  recordSample,
  setPulseVolume,
} from '../audio/calibration.js';
import { getAudioFactory } from '../audio/capture.js';
import { loadConfig, resetConfigCache } from '../config/load.js';
import { configFilePath } from '../config/paths.js';
import { AudioCaptureError, InputError } from '../errors.js';
import { resolveSource } from './record.js';

export interface CalibrateOptions {
  source?: string;
  seconds?: string | number;
  target?: string | number;
  dryRun?: boolean;
}

export interface CalibrationEntry {
  volumePct?: number;
  previousPct?: number;
  peakDb: number;
  noiseFloorDb: number;
  clippingPct: number;
  targetDb: number;
  calibratedAt: string;
}

/**
 * Store the result under audio.calibration[source] by merging into the raw
 * JSON, so no other key in the file is rewritten or reordered by a schema.
 */
export async function saveCalibration(
  source: string,
  entry: CalibrationEntry,
  file = configFilePath
): Promise<void> {
  let raw: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      raw = JSON.parse(await readFile(file, 'utf-8'));
    } catch {
      raw = {};
    }
  }
  const audio = (raw.audio ?? {}) as Record<string, unknown>;
  const cal = (audio.calibration ?? {}) as Record<string, unknown>;
  cal[source] = entry;
  audio.calibration = cal;
  raw.audio = audio;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(raw, null, 2)}\n`, 'utf-8');
  resetConfigCache();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Ask the user to speak, then set this source's volume so speech peaks near -6 dBFS. */
export async function runCalibrate(
  opts: CalibrateOptions,
  ctx: AgentContext
): Promise<void> {
  const seconds = opts.seconds === undefined ? 5 : Number(opts.seconds);
  const target =
    opts.target === undefined ? TARGET_PEAK_DB : Number(opts.target);
  if (!Number.isFinite(seconds) || seconds < 2 || seconds > 30)
    throw new InputError('--seconds must be between 2 and 30.');
  if (!Number.isFinite(target) || target > -1 || target < -30)
    throw new InputError('--target must be between -30 and -1 dBFS.');

  const config = await loadConfig();
  const factory = await getAudioFactory();
  const source = await resolveSource({ source: opts.source }, config, factory);
  const canSet = process.platform === 'linux';
  const before = await getPulseVolume(source);
  if (canSet && !before)
    ctx.note(
      pc.yellow(
        '  Could not read the Pulse volume (is pactl installed?); reporting only.\n'
      )
    );

  ctx.note(
    `${pc.bold(`\n  Source: ${before?.source ?? source}`)}${
      before ? pc.gray(`  (volume ${before.pct} %)`) : ''
    }\n`
  );
  ctx.note(
    `  Speak normally, at the distance you usually record, for ${seconds} s.\n`
  );
  if (process.stderr.isTTY && !ctx.quiet) {
    for (let i = 3; i >= 1; i--) {
      process.stderr.write(`\r  Starting in ${i}…`);
      await sleep(1000);
    }
    process.stderr.write(`\r${pc.red('● Speak now')}            \n`);
  }

  let pcm: Int16Array;
  try {
    pcm = await recordSample(source, seconds);
  } catch (err) {
    if (err instanceof AudioCaptureError) throw err;
    throw new AudioCaptureError(
      `Could not record from "${source}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const stats = analyzeLevels(pcm);
  ctx.note(
    pc.gray(
      `  Measured: peak ${stats.peakDb.toFixed(1)} dBFS, noise floor ${stats.noiseFloorDb.toFixed(0)} dBFS, clipping ${stats.clippingPct.toFixed(2)} %\n`
    )
  );

  const plan = planCalibration(stats, before?.pct ?? 100, target);
  if (!plan.ok) {
    ctx.note(pc.yellow(`  ✗ ${plan.reason}\n`));
    ctx.ok(
      'calibrate',
      { source, stats, applied: false, reason: plan.reason },
      () => {}
    );
    process.exitCode = 1;
    return;
  }

  if (!canSet || !before) {
    ctx.note(
      pc.yellow(
        `  Report only: set the input level in your OS so speech peaks near ${target} dBFS (now ${stats.peakDb.toFixed(1)}).\n`
      )
    );
    ctx.ok('calibrate', { source, stats, applied: false, plan }, () => {});
    return;
  }

  if (opts.dryRun) {
    ctx.note(
      `  Dry run: would set ${before.source} to ${plan.volumePct} % (was ${before.pct} %), speech peaks ≈ ${plan.predictedPeakDb?.toFixed(1)} dBFS.\n`
    );
    ctx.ok(
      'calibrate',
      { source: before.source, stats, applied: false, plan },
      () => {}
    );
    return;
  }

  const volumePct = plan.volumePct ?? before.pct;
  await setPulseVolume(before.source, volumePct);
  await saveCalibration(before.source, {
    volumePct,
    previousPct: before.pct,
    peakDb: Number(stats.peakDb.toFixed(1)),
    noiseFloorDb: Number(stats.noiseFloorDb.toFixed(1)),
    clippingPct: Number(stats.clippingPct.toFixed(3)),
    targetDb: target,
    calibratedAt: new Date().toISOString(),
  });
  ctx.note(
    `${pc.green('✓')} ${before.source}: ${before.pct} % → ${plan.volumePct} % (speech peaks ≈ ${plan.predictedPeakDb?.toFixed(1)} dBFS)\n`
  );
  if (stats.clippingPct > 0.5)
    ctx.note(
      pc.yellow(
        '  The sample was clipping, so this is a first step down: run recmp3 calibrate again to fine-tune. If it still clips, the analog gain (mic boost) is too high: lower it in alsamixer.\n'
      )
    );
  ctx.note(
    pc.gray(`  Undo: pactl set-source-volume ${before.source} ${before.pct}%\n`)
  );
  ctx.ok(
    'calibrate',
    {
      source: before.source,
      stats,
      applied: true,
      plan,
      previousPct: before.pct,
    },
    () => {}
  );
}
