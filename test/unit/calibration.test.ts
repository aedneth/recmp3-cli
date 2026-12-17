import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  analyzeLevels,
  clipOvershootDb,
  judge,
  parsePulseVolume,
  planCalibration,
  scalePct,
  suggestLowerPct,
} from '../../src/audio/calibration.js';
import { saveCalibration } from '../../src/commands/calibrate.js';

/** 1 s of a sine at `amp` (0..1 of full scale), 16 kHz. */
function sine(amp: number, seconds = 1, hz = 220): Int16Array {
  const n = 16_000 * seconds;
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++)
    out[i] = Math.round(
      amp * 32767 * Math.sin((2 * Math.PI * hz * i) / 16_000)
    );
  return out;
}

function concat(...parts: Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

describe('analyzeLevels', () => {
  it('measures a half-scale sine', () => {
    const s = analyzeLevels(sine(0.5));
    expect(s.peakDb).toBeCloseTo(-6, 0);
    expect(s.rmsDb).toBeCloseTo(-9, 0);
    expect(s.clippingPct).toBe(0);
  });

  it('counts clipped samples', () => {
    // Overdriven sine, hard-limited to full scale.
    const loud = sine(1.0).map((v) => Math.max(-32768, Math.min(32767, v * 3)));
    const s = analyzeLevels(Int16Array.from(loud));
    expect(s.peakDb).toBeGreaterThan(-0.1);
    expect(s.clippingPct).toBeGreaterThan(30);
  });

  it('takes the noise floor from the quiet frames, not the speech', () => {
    const quiet = sine(0.003, 2); // about -50 dBFS
    const speech = sine(0.5, 1);
    const s = analyzeLevels(concat(quiet, speech, quiet));
    expect(s.noiseFloorDb).toBeLessThan(-50);
    expect(s.peakDb).toBeCloseTo(-6, 0);
  });

  it('handles empty input', () => {
    expect(analyzeLevels(new Int16Array(0)).peakDb).toBe(-100);
  });
});

describe('judge', () => {
  const base = { seconds: 3, peakDb: -8, noiseFloorDb: -50, rmsDb: -30 };
  it('is ok for a clean signal', () => {
    expect(judge({ ...base, clippingPct: 0.1 }).level).toBe('ok');
  });
  it('flags clipping above 0.5 %', () => {
    const a = judge({ ...base, clippingPct: 0.6 });
    expect(a.level).toBe('warn');
    expect(a.problems[0]).toMatch(/clipping/);
  });
  it('flags a noise floor above -35 dBFS', () => {
    const a = judge({ ...base, noiseFloorDb: -30, clippingPct: 0 });
    expect(a.level).toBe('warn');
    expect(a.problems[0]).toMatch(/noise floor/);
  });
});

describe('pulse volume math', () => {
  it('uses the cubic scale: -18 dB is 50 %', () => {
    expect(scalePct(100, -18)).toBeCloseTo(50.1, 0);
    expect(scalePct(50, 18)).toBeCloseTo(100, 0);
  });

  it('parses pactl output', () => {
    expect(
      parsePulseVolume(
        'Volume: front-left: 32768 /  50% / -18.06 dB,   front-right: 32768 /  50% / -18.06 dB'
      )
    ).toEqual({ pct: 50, db: -18.06 });
    expect(parsePulseVolume('Volume: mono: 0 /   0% / -inf dB')).toEqual({
      pct: 0,
      db: null,
    });
    expect(parsePulseVolume('garbage')).toBeNull();
  });
});

describe('planCalibration', () => {
  const speech = (peakDb: number, floor = -55, clip = 0) => ({
    seconds: 5,
    peakDb,
    noiseFloorDb: floor,
    rmsDb: peakDb - 12,
    clippingPct: clip,
  });

  it('lowers a hot mic so speech peaks land at -6 dBFS', () => {
    const p = planCalibration(speech(-0.5), 100);
    expect(p.ok).toBe(true);
    expect(p.volumePct).toBeLessThan(100);
    expect(p.predictedPeakDb).toBeCloseTo(-6, 0);
  });

  it('raises a quiet mic, but never above 100 %', () => {
    const p = planCalibration(speech(-30), 60);
    expect(p.ok).toBe(true);
    expect(p.volumePct).toBe(100);
    expect(p.predictedPeakDb).toBeLessThan(-6);
  });

  it('does nothing when already on target', () => {
    const p = planCalibration(speech(-6), 70);
    expect(p.volumePct).toBe(70);
  });

  it('refuses when there is no speech above the floor', () => {
    const p = planCalibration(speech(-40, -45), 70);
    expect(p.ok).toBe(false);
    expect(p.reason).toMatch(/no clear speech/);
  });

  it('cuts harder when the sample clipped', () => {
    const clean = planCalibration(speech(0), 50);
    const clipped = planCalibration(speech(0, -10, 25), 50);
    expect(clipped.ok).toBe(true);
    expect(clipped.volumePct!).toBeLessThan(clean.volumePct!);
  });
});

describe('clipOvershootDb / suggestLowerPct', () => {
  it('is zero without clipping and bounded with it', () => {
    expect(clipOvershootDb(0.2)).toBe(0);
    expect(clipOvershootDb(1)).toBeCloseTo(6.8, 1);
    expect(clipOvershootDb(90)).toBe(24);
  });

  it('suggests nothing for a healthy sample', () => {
    expect(
      suggestLowerPct(
        {
          seconds: 3,
          peakDb: -10,
          noiseFloorDb: -50,
          rmsDb: -30,
          clippingPct: 0,
        },
        80
      )
    ).toBeNull();
  });

  it('suggests a lower volume for a clipping sample', () => {
    const pct = suggestLowerPct(
      { seconds: 3, peakDb: 0, noiseFloorDb: -20, rmsDb: -8, clippingPct: 10 },
      100
    );
    expect(pct).not.toBeNull();
    expect(pct!).toBeLessThan(50);
  });
});

describe('saveCalibration', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('merges per-source results without touching other keys', async () => {
    const base = join(homedir(), '.cache', 'recmp3-dev', 'tests');
    mkdirSync(base, { recursive: true });
    dir = mkdtempSync(join(base, 'cal-'));
    const file = join(dir, 'config.json');
    writeFileSync(
      file,
      JSON.stringify({
        provider: { default: 'groq' },
        audio: { source: 'default' },
      })
    );
    const entry = {
      volumePct: 40,
      peakDb: -3,
      noiseFloorDb: -50,
      clippingPct: 0,
      targetDb: -6,
      calibratedAt: '2026-12-17T00:00:00.000Z',
    };
    await saveCalibration('mic-a', entry, file);
    await saveCalibration('mic-b', { ...entry, volumePct: 80 }, file);
    const j = JSON.parse(readFileSync(file, 'utf-8'));
    expect(j.provider.default).toBe('groq');
    expect(j.audio.source).toBe('default');
    expect(j.audio.calibration['mic-a'].volumePct).toBe(40);
    expect(j.audio.calibration['mic-b'].volumePct).toBe(80);
  });
});
