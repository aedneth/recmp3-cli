import { describe, expect, it } from 'vitest';
import { Segmenter, type Utterance } from '../../src/live/segmenter.js';
import { SILERO_WINDOW, SileroVad } from '../../src/live/vad-silero.js';
import {
  SR,
  concat,
  mix,
  noise,
  silence,
  tone,
  voice,
} from './segmenter-signals.js';

// The neural detector costs a few seconds of CPU per minute of audio on a slow laptop.
const SLOW = 120_000;

function run(seg: Segmenter, pcm: Int16Array, chunk = 16000): Utterance[] {
  const out: Utterance[] = [];
  for (let o = 0; o < pcm.length; o += chunk)
    out.push(...seg.push(pcm.subarray(o, o + chunk)));
  out.push(...seg.flush());
  return out;
}
const sec = (u: Utterance) => u.samples.length / SR;
const probs = (vad: SileroVad, pcm: Int16Array): number[] => {
  const out: number[] = [];
  for (let o = 0; o + SILERO_WINDOW <= pcm.length; o += SILERO_WINDOW) {
    out.push(vad.process(pcm.subarray(o, o + SILERO_WINDOW)));
  }
  return out;
};
const share = (p: number[], from = 0) =>
  p.slice(from).filter((x) => x >= 0.5).length / (p.length - from);

describe('SileroVad', () => {
  it(
    'scores a synthetic voice as speech and everything else as not speech',
    () => {
      expect(share(probs(new SileroVad(), voice(6)), 5)).toBeGreaterThan(0.95);
      expect(share(probs(new SileroVad(), silence(4)))).toBe(0);
      expect(share(probs(new SileroVad(), noise(4, -30)))).toBe(0);
      expect(share(probs(new SileroVad(), noise(4, -8)))).toBe(0);
      expect(share(probs(new SileroVad(), tone(4, 440, -6)))).toBe(0);
    },
    SLOW
  );

  it(
    'hears the voice when it is quiet, noisy, or clipped',
    () => {
      expect(share(probs(new SileroVad(), voice(6, -40)), 5)).toBeGreaterThan(
        0.85
      );
      expect(
        share(probs(new SileroVad(), mix(voice(6), noise(6, -32))), 5)
      ).toBeGreaterThan(0.85);
      expect(share(probs(new SileroVad(), voice(6, 6)), 5)).toBeGreaterThan(
        0.7
      ); // heavy clipping
    },
    SLOW
  );

  it(
    'is deterministic, and reset() forgets the past',
    () => {
      const pcm = concat(voice(2), noise(1, -40));
      const vad = new SileroVad();
      const a = probs(vad, pcm);
      const carried = probs(vad, pcm); // state carried over
      vad.reset();
      const b = probs(vad, pcm);
      expect(b).toEqual(a);
      expect(carried).not.toEqual(a);
      for (const p of a) {
        expect(p).toBeGreaterThanOrEqual(0);
        expect(p).toBeLessThanOrEqual(1);
      }
    },
    SLOW
  );

  it('accepts float input with a scale of 1', () => {
    const pcm = voice(1);
    const asFloat = Float32Array.from(pcm, (v) => v / 32768);
    const a = new SileroVad().process(pcm.subarray(0, SILERO_WINDOW));
    const b = new SileroVad().process(asFloat.subarray(0, SILERO_WINDOW), 1);
    expect(b).toBeCloseTo(a, 5);
  });
});

describe('Segmenter with the neural detector', () => {
  it(
    'emits nothing for silence, noise or a tone',
    () => {
      expect(run(new Segmenter(), silence(15))).toEqual([]);
      expect(run(new Segmenter(), noise(15, -25))).toEqual([]);
      expect(run(new Segmenter(), tone(15, 440, -10))).toEqual([]);
    },
    SLOW
  );

  it(
    'cuts phrases at the pauses and leaves the noise between them out',
    () => {
      // Noisy room at −45 dBFS; three 5 s phrases with 2 s pauses.
      const room = (s: number, seed: number) => noise(s, -45, seed);
      const phrase = (seed: number) =>
        mix(voice(5, -16, seed), room(5, seed + 100));
      const pcm = concat(
        room(2, 1),
        phrase(11),
        room(2, 2),
        phrase(12),
        room(2, 3),
        phrase(13),
        room(4, 4)
      );
      const utts = run(new Segmenter({ minSec: 3.5, maxSec: 20 }), pcm);
      expect(utts).toHaveLength(3);
      utts.forEach((u, i) => {
        const start = 2 + i * 7;
        expect(u.cut).toBe('pause');
        expect(u.startSec).toBeGreaterThan(start - 0.35);
        expect(u.startSec).toBeLessThan(start + 0.15);
        expect(sec(u)).toBeGreaterThan(5);
        expect(sec(u)).toBeLessThan(5.9);
        expect(u.speechSec).toBeGreaterThan(4.5);
      });
    },
    SLOW
  );

  it(
    'cuts continuous speech longer than the ceiling into contiguous phrases',
    () => {
      const pcm = concat(silence(1), voice(50), silence(2));
      const utts = run(new Segmenter({ minSec: 3.5, maxSec: 12 }), pcm);
      expect(utts.length).toBeGreaterThanOrEqual(5);
      let sent = 0;
      utts.forEach((u, i) => {
        expect(sec(u)).toBeLessThanOrEqual(12.05);
        sent += sec(u);
        if (i === utts.length - 1) return;
        expect(u.cut).toBe('max');
        expect(sec(u)).toBeGreaterThanOrEqual(4.5);
        expect(utts[i + 1].startSec).toBeCloseTo(u.endSec ?? -1, 3);
      });
      expect(sent).toBeGreaterThan(49.5);
      expect(sent).toBeLessThan(51.5);
    },
    SLOW
  );

  it(
    'merges short phrases for a cloud endpoint (long minSec)',
    () => {
      const parts = [silence(1)];
      for (let i = 0; i < 6; i++)
        parts.push(voice(3, -16, 20 + i), silence(1.2));
      parts.push(silence(5));
      const pcm = concat(...parts);
      const local = run(
        new Segmenter({ minSec: 2, targetSec: 2.5, maxSec: 20 }),
        pcm
      );
      const cloud = run(
        new Segmenter({ minSec: 12, targetSec: 18, maxSec: 26 }),
        pcm
      );
      expect(local).toHaveLength(6);
      expect(cloud.length).toBeLessThanOrEqual(2);
      expect(sec(cloud[0])).toBeGreaterThanOrEqual(12);
      // Same speech either way.
      const speech = (us: Utterance[]) =>
        us.reduce((n, u) => n + u.speechSec, 0);
      expect(Math.abs(speech(local) - speech(cloud))).toBeLessThan(0.3);
    },
    SLOW
  );

  it(
    'reports live state while a phrase is open',
    () => {
      const seg = new Segmenter();
      seg.push(concat(silence(1), voice(2)));
      expect(seg.speaking).toBe(true);
      expect(seg.speechProb).toBeGreaterThan(0.5);
      expect(seg.openHasSpeech).toBe(true);
      expect(seg.openSec).toBeGreaterThan(1.9);
      expect(seg.openSec).toBeLessThan(2.4);
      seg.push(silence(3));
      expect(seg.speaking).toBe(false);
    },
    SLOW
  );
});
