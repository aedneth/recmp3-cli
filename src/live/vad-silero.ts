import {
  SILERO_WEIGHTS_B64,
  SILERO_WEIGHT_COUNT,
} from './vad-silero-weights.js';

/**
 * Silero VAD v5 (16 kHz), forward pass in plain TypeScript.
 *
 * Synchronous, no native code and no dependency: it runs wherever Node runs. The
 * network is small (about 243k weights): STFT magnitude → 4 × (Conv1d + ReLU) →
 * LSTM cell (128) → ReLU → 1×1 Conv → sigmoid. It takes 512 samples (32 ms) at a
 * time, plus the last 64 samples of the previous window as context, and returns
 * the probability that the window contains speech. Output matches the reference
 * ONNX model (see scripts/eval-vad/README.md for the check).
 */

/** Samples per window. */
export const SILERO_WINDOW = 512;
const CONTEXT = 64;
const N_FFT = 256;
const HOP = 128;
const BINS = 129;
const STEPS = 4; // STFT frames per window: (64 + 512 + 64 - 256) / 128 + 1

interface Conv {
  w: Float32Array; // [out][k][in]
  b: Float32Array;
  nIn: number;
  nOut: number;
  stride: number;
}

interface Weights {
  conv: Conv[];
  lstmW: Float32Array; // [512][256] = [W_ih | W_hh], gate order i, f, g, o
  lstmB: Float32Array; // [512]
  outW: Float32Array; // [128]
  outB: number;
}

function halfToFloat(h: number): number {
  const sign = h & 0x8000 ? -1 : 1;
  const exp = (h >> 10) & 0x1f;
  const man = h & 0x3ff;
  if (exp === 0) return sign * man * 2 ** -24;
  if (exp === 31) return man ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * (1 + man / 1024) * 2 ** (exp - 15);
}

let cached: Weights | null = null;

function layout(take: (n: number) => Float32Array): Weights {
  const conv: Conv[] = [];
  for (const [nOut, nIn, stride] of [
    [128, BINS, 1],
    [64, 128, 2],
    [64, 64, 2],
    [128, 64, 1],
  ]) {
    conv.push({ w: take(nOut * 3 * nIn), b: take(nOut), nIn, nOut, stride });
  }
  const lstmW = take(512 * 256);
  const lstmB = take(512);
  const outW = take(128);
  const outB = take(1)[0];
  if (!Number.isFinite(outB)) throw new Error('Silero weights: bad layout');
  return { conv, lstmW, lstmB, outW, outB };
}

/** Decodes the embedded weights once. Throws if the blob is damaged. */
function loadWeights(): Weights {
  if (cached) return cached;
  const raw = Buffer.from(SILERO_WEIGHTS_B64, 'base64');
  if (raw.length !== SILERO_WEIGHT_COUNT * 2) {
    throw new Error(
      `Silero weights: expected ${SILERO_WEIGHT_COUNT * 2} bytes, got ${raw.length}`
    );
  }
  let pos = 0;
  cached = layout((n) => {
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++, pos += 2)
      out[i] = halfToFloat(raw[pos] | (raw[pos + 1] << 8));
    return out;
  });
  return cached;
}

// FFT tables (radix 2, 256 points) and the periodic Hann window of the model's STFT.
const HANN = new Float64Array(N_FFT);
const COS = new Float64Array(N_FFT / 2);
const SIN = new Float64Array(N_FFT / 2);
const REV = new Uint8Array(N_FFT);
for (let i = 0; i < N_FFT; i++) {
  HANN[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N_FFT);
  let r = 0;
  for (let b = 0; b < 8; b++) r |= ((i >> b) & 1) << (7 - b);
  REV[i] = r;
}
for (let i = 0; i < N_FFT / 2; i++) {
  COS[i] = Math.cos((2 * Math.PI * i) / N_FFT);
  SIN[i] = -Math.sin((2 * Math.PI * i) / N_FFT);
}

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

export class SileroVad {
  private readonly weights: Weights;
  /** 64 context + 512 new + 64 reflected. */
  private readonly x = new Float32Array(CONTEXT + SILERO_WINDOW + CONTEXT);
  private readonly re = new Float64Array(N_FFT);
  private readonly im = new Float64Array(N_FFT);
  private readonly layers: Float32Array[];
  /** LSTM input: [features (128) | hidden state (128)]. */
  private readonly xh = new Float32Array(256);
  private readonly cell = new Float32Array(128);
  private readonly gates = new Float32Array(512);

  /**
   * `float32Weights` replaces the embedded half-float weights with full-precision
   * ones in the same layout (only used to check the port against the reference).
   */
  constructor(float32Weights?: Float32Array) {
    if (float32Weights) {
      if (float32Weights.length !== SILERO_WEIGHT_COUNT)
        throw new Error('Silero weights: bad length');
      let pos = 0;
      this.weights = layout((n) => {
        const part = float32Weights.slice(pos, pos + n);
        pos += n;
        return part;
      });
    } else {
      this.weights = loadWeights();
    }
    this.layers = [
      new Float32Array(STEPS * BINS),
      new Float32Array(4 * 128),
      new Float32Array(2 * 64),
      new Float32Array(64),
      new Float32Array(128),
    ];
  }

  /** Forget the audio seen so far (new recording, or a gap in the stream). */
  reset(): void {
    this.x.fill(0);
    this.xh.fill(0);
    this.cell.fill(0);
  }

  /**
   * Speech probability (0 to 1) of the next 512 samples.
   * `scale` converts the input to the −1..1 range (1/32768 for 16-bit PCM).
   */
  process(window: ArrayLike<number>, scale = 1 / 32768): number {
    const { x, re, im } = this;
    const end = CONTEXT + SILERO_WINDOW;
    x.copyWithin(0, SILERO_WINDOW, end); // previous tail becomes the context
    for (let i = 0; i < SILERO_WINDOW; i++) x[CONTEXT + i] = window[i] * scale;
    for (let i = 0; i < CONTEXT; i++) x[end + i] = x[end - 2 - i]; // reflect padding

    // STFT magnitude, laid out [step][bin].
    const mag = this.layers[0];
    for (let t = 0; t < STEPS; t++) {
      const off = t * HOP;
      for (let n = 0; n < N_FFT; n++) {
        const j = REV[n];
        re[j] = x[off + n] * HANN[n];
        im[j] = 0;
      }
      for (
        let size = 2, step = N_FFT / 2;
        size <= N_FFT;
        size <<= 1, step >>= 1
      ) {
        const half = size >> 1;
        for (let start = 0; start < N_FFT; start += size) {
          for (let j = 0, tw = 0; j < half; j++, tw += step) {
            const a = start + j;
            const b = a + half;
            const wr = COS[tw];
            const wi = SIN[tw];
            const tr = re[b] * wr - im[b] * wi;
            const ti = re[b] * wi + im[b] * wr;
            re[b] = re[a] - tr;
            im[b] = im[a] - ti;
            re[a] += tr;
            im[a] += ti;
          }
        }
      }
      const row = t * BINS;
      for (let k = 0; k < BINS; k++)
        mag[row + k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
    }

    // Encoder: four Conv1d (kernel 3, padding 1) + ReLU over the time axis.
    let input = mag;
    let steps = STEPS;
    for (let l = 0; l < 4; l++) {
      const { w, b, nIn, nOut, stride } = this.weights.conv[l];
      const out = this.layers[l + 1];
      const outSteps = Math.floor((steps - 1) / stride) + 1;
      for (let t = 0; t < outSteps; t++) {
        for (let o = 0; o < nOut; o++) {
          let acc = b[o];
          for (let k = 0; k < 3; k++) {
            const ti = t * stride + k - 1;
            if (ti < 0 || ti >= steps) continue;
            const wo = (o * 3 + k) * nIn;
            const io = ti * nIn;
            let i = 0;
            for (; i + 4 <= nIn; i += 4) {
              acc +=
                w[wo + i] * input[io + i] +
                w[wo + i + 1] * input[io + i + 1] +
                w[wo + i + 2] * input[io + i + 2] +
                w[wo + i + 3] * input[io + i + 3];
            }
            for (; i < nIn; i++) acc += w[wo + i] * input[io + i];
          }
          out[t * nOut + o] = acc > 0 ? acc : 0;
        }
      }
      input = out;
      steps = outSteps;
    }

    // LSTM cell, then ReLU → 1×1 Conv → sigmoid.
    const { lstmW, lstmB, outW, outB } = this.weights;
    const { xh, cell, gates } = this;
    xh.set(input.subarray(0, 128), 0);
    for (let r = 0; r < 512; r++) {
      let acc = lstmB[r];
      const ro = r * 256;
      for (let j = 0; j < 256; j += 4) {
        acc +=
          lstmW[ro + j] * xh[j] +
          lstmW[ro + j + 1] * xh[j + 1] +
          lstmW[ro + j + 2] * xh[j + 2] +
          lstmW[ro + j + 3] * xh[j + 3];
      }
      gates[r] = acc;
    }
    let y = outB;
    for (let j = 0; j < 128; j++) {
      const c =
        sigmoid(gates[128 + j]) * cell[j] +
        sigmoid(gates[j]) * Math.tanh(gates[256 + j]);
      cell[j] = c;
      const h = sigmoid(gates[384 + j]) * Math.tanh(c);
      xh[128 + j] = h;
      if (h > 0) y += outW[j] * h;
    }
    return sigmoid(y);
  }
}
