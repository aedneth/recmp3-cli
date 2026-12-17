import {
  type Advice,
  type LevelStats,
  type PulseVolume,
  analyzeLevels,
  getPulseVolume,
  judge,
  pulseSourceName,
  recordSample,
  suggestLowerPct,
} from '../audio/calibration.js';
import { getAudioFactory } from '../audio/capture.js';
import type { RecmpConfig } from '../config/schema.js';
import { resolveSource } from './record.js';

export interface MicReport {
  source: string;
  stats: LevelStats;
  advice: Advice;
  pulse: PulseVolume | null;
  /** Suggested `pactl set-source-volume` percent, when the signal is too hot. */
  suggestedPct: number | null;
  /** Ready-to-run command for the suggestion (Linux only). */
  fixCommand?: string;
}

/** Records a short sample from the resolved source and measures it. */
export async function micCheck(
  config: RecmpConfig,
  opts: { source?: string; seconds?: number } = {}
): Promise<MicReport> {
  const factory = await getAudioFactory();
  const source = await resolveSource({ source: opts.source }, config, factory);
  const pcm = await recordSample(source, opts.seconds ?? 3);
  const stats = analyzeLevels(pcm);
  const advice = judge(stats);
  const pulse = await getPulseVolume(source);
  const suggestedPct = pulse ? suggestLowerPct(stats, pulse.pct) : null;
  const name = pulse?.source ?? (await pulseSourceName(source));
  return {
    source,
    stats,
    advice,
    pulse,
    suggestedPct,
    fixCommand:
      suggestedPct !== null && name
        ? `pactl set-source-volume ${name} ${suggestedPct}%`
        : undefined,
  };
}
