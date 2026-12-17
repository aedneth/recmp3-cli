import { describe, expect, it } from 'vitest';
import {
  FRAME,
  Segmenter,
  type Utterance,
  frameDb,
} from '../../src/live/segmenter.js';
import { EnergyVad } from '../../src/live/vad-energy.js';
import {
  SR,
  babble,
  concat,
  mix,
  noise,
  silence,
  tone,
} from './segmenter-signals.js';

/** Feeds a signal the way the recorder does (uneven chunks) and returns every utterance. */
function run(seg: Segmenter, pcm: Int16Array, chunk = 1600): Utterance[] {
  const out: Utterance[] = [];
  for (let o = 0; o < pcm.length; o += chunk)
    out.push(...seg.push(pcm.subarray(o, o + chunk)));
  out.push(...seg.flush());
  return out;
}
const sec = (u: Utterance) => u.samples.length / SR;
/** A quiet room: noise at −60 dBFS. */
const room = (s: number, seed = 5) => noise(s, -60, seed);
/** A tone burst over the room noise. */
const burst = (s: number) => mix(tone(s, 300, -12), room(s, 9));

describe('Segmenter API', () => {
  it('keeps the public surface the recorder uses', () => {
    expect(FRAME).toBe(480);
    const seg = new Segmenter();
    expect(seg.vadKind).toBe('silero');
    expect(seg.openSec).toBe(0);
    expect(seg.openHasSpeech).toBe(false);
    expect(seg.openSamples()).toBeInstanceOf(Int16Array);
    expect(typeof seg.threshold).toBe('number');
    expect(typeof seg.noiseFloorDb).toBe('number');
    expect(seg.speaking).toBe(false);
    expect(seg.push(new Int16Array(0))).toEqual([]);
    expect(seg.flush()).toEqual([]);
  });

  it('selects the detector', () => {
    expect(new Segmenter({ vad: 'energy' }).vadKind).toBe('energy');
    expect(new Segmenter({ vad: 'silero' }).vadKind).toBe('silero');
    expect(new Segmenter({ vad: 'auto' }).vadKind).toBe('silero');
  });

  it('frameDb measures level in dBFS', () => {
    expect(frameDb(new Int16Array(480))).toBe(-100);
    expect(frameDb(new Int16Array(480).fill(32767))).toBeCloseTo(0, 1);
    expect(frameDb(tone(0.03, 1000, -20))).toBeCloseTo(-23, 0); // sine RMS is 3 dB under its peak
  });
});

describe('Segmenter cut policy (energy detector)', () => {
  it('emits nothing for silence', () => {
    const seg = new Segmenter({ vad: 'energy' });
    expect(run(seg, silence(20))).toEqual([]);
    expect(seg.openHasSpeech).toBe(false);
  });

  it('emits nothing for steady noise', () => {
    expect(run(new Segmenter({ vad: 'energy' }), noise(30, -30))).toEqual([]);
  });

  it('cuts bursts separated by long gaps into one utterance each, without the silence', () => {
    // 3 s of room, then four 2 s bursts with 4.5 s gaps (longer than the idle gap).
    const parts = [room(3)];
    for (let i = 0; i < 4; i++) parts.push(burst(2), room(4.5, 20 + i));
    const utts = run(new Segmenter({ vad: 'energy' }), concat(...parts));
    expect(utts).toHaveLength(4);
    utts.forEach((u, i) => {
      expect(u.index).toBe(i);
      expect(u.cut).toBe('pause');
      const burstStart = 3 + i * 6.5;
      // 200 ms of pre-roll and 300 ms of tail around the 2 s burst.
      expect(u.startSec).toBeGreaterThan(burstStart - 0.3);
      expect(u.startSec).toBeLessThanOrEqual(burstStart);
      expect(sec(u)).toBeGreaterThan(2.2);
      expect(sec(u)).toBeLessThan(2.7);
      expect(u.speechSec).toBeGreaterThan(1.8);
      expect(u.speechSec).toBeLessThan(2.2);
      expect(u.speechDb).toBeGreaterThan(-20);
      expect(u.endSec).toBeCloseTo(u.startSec + sec(u), 2);
    });
    const sent = utts.reduce((n, u) => n + sec(u), 0);
    expect(sent).toBeLessThan(11); // 29 s recorded, 8 s of sound
  });

  it('holds short phrases together below minSec and drops the silence between them', () => {
    // Five 1 s bursts with 1 s gaps: under minSec no 1 s pause closes the phrase.
    const parts = [room(2)];
    for (let i = 0; i < 5; i++) parts.push(burst(1), room(1, 30 + i));
    parts.push(room(6));
    const utts = run(
      new Segmenter({ vad: 'energy', minSec: 12, targetSec: 18, maxSec: 26 }),
      concat(...parts)
    );
    expect(utts).toHaveLength(1);
    const u = utts[0];
    expect(u.speechSec).toBeGreaterThan(4.5);
    expect(u.speechSec).toBeLessThan(5.5);
    // 9 s from first to last sound, but each 1 s gap is shortened to 0.5 s of padding.
    expect((u.endSec ?? 0) - u.startSec).toBeGreaterThan(9);
    expect(sec(u)).toBeLessThan(8);
    expect(sec(u)).toBeGreaterThan(6.5);
  });

  it('accepts shorter pauses as the phrase grows', () => {
    // 4 s bursts with 0.6 s gaps. minSec 2 / target 3: at 4 s a 0.4 s pause is enough.
    const parts = [room(2)];
    for (let i = 0; i < 4; i++) parts.push(burst(4), room(0.6, 40 + i));
    parts.push(room(3));
    const cutEach = run(
      new Segmenter({ vad: 'energy', minSec: 2, targetSec: 3, maxSec: 20 }),
      concat(...parts)
    );
    expect(cutEach).toHaveLength(4);
    for (const u of cutEach) expect(u.cut).toBe('pause');
    // minSec 10: the same 0.6 s gaps no longer cut before 10 s of audio.
    const merged = run(
      new Segmenter({ vad: 'energy', minSec: 10, targetSec: 12, maxSec: 30 }),
      concat(...parts)
    );
    expect(merged.length).toBeLessThan(4);
    expect(sec(merged[0])).toBeGreaterThan(10);
  });

  it('never exceeds maxSec on continuous sound, and cuts at a quiet point', () => {
    const pcm = concat(room(1), babble(47), room(2));
    const utts = run(
      new Segmenter({ vad: 'energy', minSec: 3.5, maxSec: 10 }),
      pcm
    );
    expect(utts.length).toBeGreaterThanOrEqual(5);
    let sent = 0;
    utts.forEach((u, i) => {
      expect(sec(u)).toBeLessThanOrEqual(10.05);
      sent += sec(u);
      if (i === utts.length - 1) return;
      expect(u.cut).toBe('max');
      expect(sec(u)).toBeGreaterThanOrEqual(4); // the valley is searched past minSec
      // Contiguous: nothing is lost at a forced cut.
      expect(utts[i + 1].startSec).toBeCloseTo(u.endSec ?? -1, 3);
      // The cut sits in a trough of the babble: far quieter than the phrase's speech.
      const edge = concat(
        u.samples.subarray(u.samples.length - 512),
        utts[i + 1].samples.subarray(0, 512)
      );
      expect(frameDb(edge)).toBeLessThan(u.speechDb - 8);
    });
    expect(sent).toBeGreaterThan(46.5);
    expect(sent).toBeLessThan(48.5);
  });

  it('drops a blip shorter than minSpeechMs', () => {
    const pcm = concat(room(3), burst(0.1), room(6));
    expect(run(new Segmenter({ vad: 'energy' }), pcm)).toEqual([]);
  });

  it('gives the same utterances whatever the chunk size', () => {
    const parts = [room(2)];
    for (let i = 0; i < 3; i++) parts.push(burst(2.5), room(4.5, 50 + i));
    const pcm = concat(...parts);
    const a = run(new Segmenter({ vad: 'energy' }), pcm, 160);
    const b = run(new Segmenter({ vad: 'energy' }), pcm, 16000);
    const c = run(new Segmenter({ vad: 'energy' }), pcm, 7919);
    expect(a).toHaveLength(3);
    for (const other of [b, c]) {
      expect(other.map((u) => [u.startSec, u.samples.length])).toEqual(
        a.map((u) => [u.startSec, u.samples.length])
      );
    }
  });

  it('flush closes the open utterance and the next one starts clean', () => {
    const seg = new Segmenter({ vad: 'energy' });
    const first = concat(room(2), burst(3));
    expect(seg.push(first)).toEqual([]);
    expect(seg.openHasSpeech).toBe(true);
    expect(seg.openSec).toBeGreaterThan(2.5);
    expect(seg.openSamples().length).toBe(Math.round(seg.openSec * SR));
    const flushed = seg.flush();
    expect(flushed).toHaveLength(1);
    expect(flushed[0].cut).toBe('end');
    expect(flushed[0].index).toBe(0);
    expect(seg.openSec).toBe(0);
    expect(seg.openHasSpeech).toBe(false);
    expect(seg.flush()).toEqual([]);
    // Time keeps counting across the flush (pause and resume of a recording).
    const more = [
      ...seg.push(concat(room(1), burst(3), room(1))),
      ...seg.flush(),
    ];
    expect(more).toHaveLength(1);
    expect(more[0].index).toBe(1);
    expect(more[0].startSec).toBeGreaterThan(first.length / SR + 0.7);
  });

  it('keeps the trailing samples that do not fill a window', () => {
    const seg = new Segmenter({ vad: 'energy' });
    const pcm = concat(room(2), burst(1.01));
    const utts = run(seg, pcm);
    expect(utts).toHaveLength(1);
    expect(utts[0].endSec).toBeCloseTo(pcm.length / SR, 3);
    expect(utts[0].samples.length).toBe(
      Math.round(((utts[0].endSec ?? 0) - utts[0].startSec) * SR)
    );
  });
});

describe('EnergyVad', () => {
  const score = (vad: EnergyVad, pcm: Int16Array): number[] => {
    const out: number[] = [];
    for (let o = 0; o + 512 <= pcm.length; o += 512)
      out.push(vad.process(pcm.subarray(o, o + 512)));
    return out;
  };

  it('ignores DC offset and rumble', () => {
    const vad = new EnergyVad();
    const pcm = room(4);
    // A large DC offset plus 30 Hz rumble, far louder than the room noise.
    for (let i = 0; i < pcm.length; i++)
      pcm[i] += 6000 + Math.round(3000 * Math.sin((2 * Math.PI * 30 * i) / SR));
    const s = score(vad, pcm).slice(10);
    expect(Math.max(...s)).toBeLessThan(0.35);
    expect(vad.lastDb).toBeLessThan(-30);
  });

  it('follows the noise floor without a fixed ceiling', () => {
    const vad = new EnergyVad();
    // Loud room (−25 dBFS) with louder bursts: the old −28 dBFS cap would call all of it speech.
    const loudRoom = noise(6, -25);
    const s1 = score(vad, loudRoom).slice(20);
    expect(Math.max(...s1)).toBeLessThan(0.35);
    expect(vad.thresholdDb).toBeGreaterThan(-22);
    const s2 = score(vad, mix(tone(1, 300, -3), noise(1, -25, 8)));
    expect(s2.filter((p) => p >= 0.5).length).toBeGreaterThan(s2.length * 0.9);
  });

  it('scores digital silence as zero', () => {
    const vad = new EnergyVad();
    expect(Math.max(...score(vad, silence(2)))).toBe(0);
    expect(vad.thresholdDb).toBeLessThan(-50);
  });
});
