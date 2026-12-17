#!/usr/bin/env node
// Regenerates src/live/vad-silero-weights.ts from the official Silero VAD v5 ONNX file.
//
//   curl -L -o silero_vad.onnx https://github.com/snakers4/silero-vad/raw/v5.1.2/src/silero_vad/data/silero_vad.onnx
//   node scripts/eval-vad/export-silero-weights.mjs silero_vad.onnx
//
// It reads the ONNX protobuf directly (no dependencies), takes the 16 kHz branch,
// re-lays the tensors in the order src/live/vad-silero.ts walks them, and stores
// them as IEEE half floats in base64.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXPECTED_SHA256 =
  '2623a2953f6ff3d2c1e61740c6cdb7168133479b267dfef114a4a3cc5bdd788f'; // v5.1.2

// --- minimal protobuf reader -------------------------------------------------
function fields(buf) {
  const out = [];
  let pos = 0;
  const varint = () => {
    let v = 0n;
    let sh = 0n;
    let b;
    do {
      b = buf[pos++];
      v |= BigInt(b & 127) << sh;
      sh += 7n;
    } while (b & 128);
    return v;
  };
  while (pos < buf.length) {
    const key = Number(varint());
    const field = key >> 3;
    const wt = key & 7;
    if (wt === 0) out.push([field, wt, varint()]);
    else if (wt === 2) {
      const len = Number(varint());
      out.push([field, wt, buf.subarray(pos, pos + len)]);
      pos += len;
    } else if (wt === 5) {
      out.push([field, wt, buf.subarray(pos, pos + 4)]);
      pos += 4;
    } else if (wt === 1) {
      out.push([field, wt, buf.subarray(pos, pos + 8)]);
      pos += 8;
    } else throw new Error(`unsupported wire type ${wt}`);
  }
  return out;
}
const text = (b) => Buffer.from(b).toString('utf8');

/** TensorProto → { name, dims, data: Float32Array } (float tensors only). */
function tensor(buf) {
  const t = { name: '', dims: [], type: 0, data: null };
  let raw = null;
  for (const [f, wt, v] of fields(buf)) {
    if (f === 1) {
      if (wt === 0) t.dims.push(Number(v));
      else {
        // packed: a run of varints
        let d = 0n;
        let sh = 0n;
        for (const b of v) {
          d |= BigInt(b & 127) << sh;
          sh += 7n;
          if (!(b & 128)) {
            t.dims.push(Number(d));
            d = 0n;
            sh = 0n;
          }
        }
      }
    } else if (f === 2) t.type = Number(v);
    else if (f === 8) t.name = text(v);
    else if (f === 9 || f === 4) raw = v;
  }
  if (t.type === 1 && raw) {
    const copy = Buffer.from(raw);
    t.data = new Float32Array(copy.buffer, copy.byteOffset, copy.length / 4);
  }
  return t;
}

/** Collects every float Constant in the graph and its subgraphs, by output name. */
function constants(graphBuf, out = {}) {
  for (const [f, , node] of fields(graphBuf)) {
    if (f !== 1) continue; // GraphProto.node
    let op = '';
    let output = '';
    const attrs = [];
    for (const [nf, , nv] of fields(node)) {
      if (nf === 2) output = text(nv);
      else if (nf === 4) op = text(nv);
      else if (nf === 5) attrs.push(nv);
    }
    for (const a of attrs) {
      for (const [af, , av] of fields(a)) {
        if (af === 5 && op === 'Constant') {
          const t = tensor(av);
          if (t.data) out[output] = t;
        } else if (af === 6) constants(av, out); // subgraph (If branches)
      }
    }
  }
  return out;
}

// --- float32 → float16 (round to nearest even) --------------------------------
const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
function toHalf(value) {
  f32[0] = value;
  const x = u32[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = (x >>> 23) & 0xff;
  let man = x & 0x7fffff;
  if (exp === 0xff) return sign | 0x7c00 | (man ? 0x200 : 0);
  const e = exp - 127 + 15;
  if (e >= 31) throw new Error(`weight ${value} does not fit in a half float`);
  if (e <= 0) {
    if (e < -10) return sign;
    man |= 0x800000;
    const shift = 14 - e;
    let half = man >>> shift;
    const rem = man & ((1 << shift) - 1);
    const mid = 1 << (shift - 1);
    if (rem > mid || (rem === mid && half & 1)) half++;
    return sign | half;
  }
  let half = (e << 10) | (man >>> 13);
  const rem = man & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && half & 1)) half++;
  return sign | half;
}

// --- main --------------------------------------------------------------------
const src = process.argv[2];
if (!src) {
  console.error(
    'usage: node scripts/eval-vad/export-silero-weights.mjs <silero_vad.onnx> [out.ts] [--f32 weights.f32]'
  );
  process.exit(2);
}
const file = readFileSync(src);
const sha = createHash('sha256').update(file).digest('hex');
if (sha !== EXPECTED_SHA256)
  console.error(
    `warning: sha256 ${sha} is not the v5.1.2 file this was written for`
  );

let graphBuf = null;
for (const [f, , v] of fields(file)) if (f === 7) graphBuf = v; // ModelProto.graph
const all = constants(graphBuf);
const W = {};
for (const [name, t] of Object.entries(all)) {
  const m = name.match(
    /then_branch__Inline_0__((?:stft|encoder|decoder)\.[\w.]+)$/
  ); // 16 kHz branch
  if (m) W[m[1]] = t;
}
const need = (name, dims) => {
  const t = W[name];
  if (!t || t.dims.join() !== dims.join())
    throw new Error(`tensor ${name}: expected [${dims}], got [${t?.dims}]`);
  return t.data;
};

const parts = [];
// Encoder: Conv1d weights [out, in, 3] re-laid as [out][k][in] so the inner loop is contiguous.
for (const [i, O, I] of [
  [0, 128, 129],
  [1, 64, 128],
  [2, 64, 64],
  [3, 128, 64],
]) {
  const w = need(`encoder.${i}.reparam_conv.weight`, [O, I, 3]);
  const d = new Float32Array(O * 3 * I);
  for (let o = 0; o < O; o++)
    for (let c = 0; c < I; c++)
      for (let k = 0; k < 3; k++)
        d[(o * 3 + k) * I + c] = w[(o * I + c) * 3 + k];
  parts.push(d, need(`encoder.${i}.reparam_conv.bias`, [O]));
}
// LSTM cell: [W_ih | W_hh] merged into [512][256], biases summed (PyTorch gate order i, f, g, o).
const wih = need('decoder.rnn.weight_ih', [512, 128]);
const whh = need('decoder.rnn.weight_hh', [512, 128]);
const bih = need('decoder.rnn.bias_ih', [512]);
const bhh = need('decoder.rnn.bias_hh', [512]);
const wl = new Float32Array(512 * 256);
const bl = new Float32Array(512);
for (let r = 0; r < 512; r++) {
  wl.set(wih.subarray(r * 128, r * 128 + 128), r * 256);
  wl.set(whh.subarray(r * 128, r * 128 + 128), r * 256 + 128);
  bl[r] = bih[r] + bhh[r];
}
parts.push(
  wl,
  bl,
  need('decoder.decoder.2.weight', [1, 128, 1]),
  need('decoder.decoder.2.bias', [1])
);

// The STFT basis is a periodic Hann window times a DFT; the runtime computes it with an FFT.
const basis = need('stft.forward_basis_buffer', [258, 1, 256]);
for (let n = 0; n < 256; n++) {
  const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / 256);
  if (Math.abs(basis[n] - hann) > 1e-6)
    throw new Error('STFT window is not a periodic Hann window');
}

const count = parts.reduce((n, p) => n + p.length, 0);
const bytes = Buffer.alloc(count * 2);
let o = 0;
for (const p of parts) {
  for (const v of p) {
    bytes.writeUInt16LE(toHalf(v), o);
    o += 2;
  }
}
const b64 = bytes.toString('base64');
// --f32 <file>: also dump the same layout at full precision (for check-reference.mts).
const f32At = process.argv.indexOf('--f32');
if (f32At > 0) {
  const full = new Float32Array(count);
  let at = 0;
  for (const p of parts) {
    full.set(p, at);
    at += p.length;
  }
  writeFileSync(process.argv[f32At + 1], Buffer.from(full.buffer));
}
const here = dirname(fileURLToPath(import.meta.url));
const outArg =
  process.argv[3] && process.argv[3] !== '--f32' ? process.argv[3] : undefined;
const out =
  outArg ?? join(here, '..', '..', 'src', 'live', 'vad-silero-weights.ts');
writeFileSync(
  out,
  `/**
 * Silero VAD v5 (16 kHz) weights as IEEE half floats, base64.
 *
 * Generated by scripts/eval-vad/export-silero-weights.mjs from silero_vad.onnx v5.1.2
 * (sha256 ${sha}). Do not edit by hand.
 *
 * Silero VAD — https://github.com/snakers4/silero-vad
 * MIT License. Copyright (c) 2020-present Silero Team.
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this
 * software and associated documentation files (the "Software"), to deal in the Software
 * without restriction, including without limitation the rights to use, copy, modify,
 * merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
 * permit persons to whom the Software is furnished to do so, subject to the following
 * conditions: The above copyright notice and this permission notice shall be included
 * in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED
 * "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
 * TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
 * NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR
 * ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
 * OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
 * OTHER DEALINGS IN THE SOFTWARE.
 */

/** Number of half-float values in the blob. */
export const SILERO_WEIGHT_COUNT = ${count};

export const SILERO_WEIGHTS_B64 =
  '${b64}';
`
);
console.log(
  `wrote ${out}: ${count} values, ${bytes.length} bytes, ${b64.length} base64 chars`
);
