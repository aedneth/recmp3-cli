/** Synthetic 16 kHz signals for the segmenter tests. Deterministic: no Math.random. */

export const SR = 16000;

/** Small deterministic PRNG (mulberry32), uniform in [-1, 1). */
export function noiseSource(seed = 1): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2147483648 - 1;
  };
}

const toPcm = (x: Float64Array): Int16Array => {
  const out = new Int16Array(x.length);
  for (let i = 0; i < x.length; i++)
    out[i] = Math.max(-32768, Math.min(32767, Math.round(x[i] * 32767)));
  return out;
};

export function silence(sec: number): Int16Array {
  return new Int16Array(Math.round(sec * SR));
}

/** White noise at `db` dBFS RMS. */
export function noise(sec: number, db: number, seed = 7): Int16Array {
  const rnd = noiseSource(seed);
  const amp = 10 ** (db / 20) * Math.sqrt(3); // uniform noise: rms = amp / sqrt(3)
  const x = new Float64Array(Math.round(sec * SR));
  for (let i = 0; i < x.length; i++) x[i] = rnd() * amp;
  return toPcm(x);
}

/** Sine tone at `db` dBFS peak. */
export function tone(sec: number, hz = 440, db = -12): Int16Array {
  const amp = 10 ** (db / 20);
  const x = new Float64Array(Math.round(sec * SR));
  for (let i = 0; i < x.length; i++)
    x[i] = amp * Math.sin((2 * Math.PI * hz * i) / SR);
  return toPcm(x);
}

/**
 * Speech-like babble for the energy detector: noise whose loudness swings about
 * 30 dB at syllable rate (4 Hz), so it has the peaks and troughs of talking but
 * no real pause.
 */
export function babble(sec: number, db = -14, seed = 3): Int16Array {
  const rnd = noiseSource(seed);
  const amp = 10 ** (db / 20) * Math.sqrt(3);
  const x = new Float64Array(Math.round(sec * SR));
  for (let i = 0; i < x.length; i++) {
    const env = 0.5 - 0.5 * Math.cos((2 * Math.PI * 4 * i) / SR); // 0..1
    x[i] = rnd() * amp * (0.03 + 0.97 * env * env);
  }
  return toPcm(x);
}

/**
 * A crude synthetic voice: a glottal pulse train with drifting pitch through
 * three formant resonators that move between vowels, with syllable rhythm.
 * Real enough for the neural detector to score it as speech.
 */
export function voice(sec: number, db = -16, seed = 11): Int16Array {
  const n = Math.round(sec * SR);
  const rnd = noiseSource(seed);
  const vowels = [
    [730, 1090, 2440], // a
    [270, 2290, 3010], // i
    [300, 870, 2240], // u
    [530, 1840, 2480], // e
    [570, 840, 2410], // o
  ];
  const src = new Float64Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const f0 =
      120 +
      25 * Math.sin(2 * Math.PI * 0.7 * t) +
      8 * Math.sin(2 * Math.PI * 5.1 * t);
    phase += f0 / SR;
    if (phase >= 1) {
      phase -= 1;
      src[i] = 1;
    }
    src[i] += 0.02 * rnd(); // breath
  }
  const out = new Float64Array(n);
  const syll = 0.22; // seconds per syllable
  for (let f = 0; f < 3; f++) {
    let y1 = 0;
    let y2 = 0;
    for (let i = 0; i < n; i++) {
      const pos = i / SR / syll;
      const k = Math.floor(pos);
      const glide = Math.max(0, (pos - k - 0.7) / 0.3); // slide into the next vowel
      const from = vowels[(k * 7 + 3) % 5][f];
      const to = vowels[((k + 1) * 7 + 3) % 5][f];
      const fc = from + (to - from) * glide;
      const r = Math.exp((-Math.PI * (60 + 40 * f)) / SR);
      const c1 = 2 * r * Math.cos((2 * Math.PI * fc) / SR);
      const y = src[i] + c1 * y1 - r * r * y2;
      y2 = y1;
      y1 = y;
      out[i] += y / (f + 1);
    }
  }
  // Syllable envelope and level.
  let peak = 1e-9;
  for (let i = 0; i < n; i++) {
    const pos = (i / SR / syll) % 1;
    const env = 0.25 + 0.75 * Math.sin(Math.PI * pos) ** 0.5;
    out[i] *= env;
    if (Math.abs(out[i]) > peak) peak = Math.abs(out[i]);
  }
  const amp = 10 ** (db / 20) / peak;
  for (let i = 0; i < n; i++) out[i] *= amp * 3; // peaks a few dB over the nominal level, clipped by toPcm
  return toPcm(out);
}

export function concat(...parts: Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Sample-wise sum of two signals of the same length. */
export function mix(a: Int16Array, b: Int16Array): Int16Array {
  const out = new Int16Array(a.length);
  for (let i = 0; i < a.length; i++)
    out[i] = Math.max(-32768, Math.min(32767, a[i] + (b[i] ?? 0)));
  return out;
}
