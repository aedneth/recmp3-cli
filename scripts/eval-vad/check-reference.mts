/**
 * Checks the TypeScript Silero port against the official ONNX model run by ONNX Runtime.
 *
 * onnxruntime-node is NOT a dependency of recmp3. Install it somewhere else and point here:
 *
 *   mkdir -p ~/.cache/recmp3-dev/vad/ref && cd ~/.cache/recmp3-dev/vad/ref && npm init -y
 *   npm install --ignore-scripts onnxruntime-node
 *   curl -L -o ../silero_vad.onnx https://github.com/snakers4/silero-vad/raw/v5.1.2/src/silero_vad/data/silero_vad.onnx
 *   node scripts/eval-vad/export-silero-weights.mjs ../silero_vad.onnx --f32 ../silero.f32   (optional)
 *
 *   npx tsx scripts/eval-vad/check-reference.mts --ort ~/.cache/recmp3-dev/vad/ref \
 *       --onnx ~/.cache/recmp3-dev/vad/silero_vad.onnx [--f32 ~/.cache/recmp3-dev/vad/silero.f32] a.wav b.wav
 *
 * Passes when the full-precision port stays within 1e-3 of the reference and the
 * shipped half-float weights change under 0.1 % of the speech / no-speech decisions.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { SILERO_WINDOW, SileroVad } from '../../src/live/vad-silero.ts';
import { home, readWav } from './wav.mts';

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const ortDir = opt('--ort');
const onnx = opt('--onnx');
const f32Path = opt('--f32');
if (!ortDir || !onnx || args.length === 0) {
  console.error(
    'usage: check-reference.mts --ort <dir with node_modules/onnxruntime-node> --onnx <silero_vad.onnx> [--f32 <weights.f32>] <wav>...'
  );
  process.exit(2);
}
// biome-ignore lint/suspicious/noExplicitAny: optional tool, no types installed
const ort: any = createRequire(join(home(ortDir), 'package.json'))(
  'onnxruntime-node'
);
const session = await ort.InferenceSession.create(home(onnx), {
  intraOpNumThreads: 1,
  interOpNumThreads: 1,
});
const sr = new ort.Tensor('int64', BigInt64Array.from([16000n]), []);

let full: Float32Array | undefined;
if (f32Path) {
  const b = readFileSync(home(f32Path));
  full = new Float32Array(
    b.buffer.slice(b.byteOffset, b.byteOffset + b.length)
  );
}

const total = { n: 0, flips16: 0, max16: 0, max32: 0 };
for (const file of args) {
  const pcm = readWav(home(file));
  const n = Math.floor(pcm.length / SILERO_WINDOW);
  const half = new SileroVad();
  const exact = full ? new SileroVad(full) : null;
  let state = new ort.Tensor('float32', new Float32Array(256), [2, 1, 128]);
  const x = new Float32Array(64 + SILERO_WINDOW);
  let max16 = 0;
  let max32 = 0;
  let flips16 = 0;
  let flips32 = 0;
  let tsMs = 0;
  let ortMs = 0;
  for (let k = 0; k < n; k++) {
    const win = pcm.subarray(k * SILERO_WINDOW, (k + 1) * SILERO_WINDOW);
    x.copyWithin(0, SILERO_WINDOW);
    for (let j = 0; j < SILERO_WINDOW; j++) x[64 + j] = win[j] / 32768;
    let t = performance.now();
    const r = await session.run({
      input: new ort.Tensor('float32', x, [1, x.length]),
      state,
      sr,
    });
    ortMs += performance.now() - t;
    state = r.stateN;
    const ref = r.output.data[0] as number;
    t = performance.now();
    const p16 = half.process(win);
    tsMs += performance.now() - t;
    max16 = Math.max(max16, Math.abs(p16 - ref));
    if (p16 >= 0.5 !== ref >= 0.5) flips16++;
    if (exact) {
      const p32 = exact.process(win);
      max32 = Math.max(max32, Math.abs(p32 - ref));
      if (p32 >= 0.5 !== ref >= 0.5) flips32++;
    }
  }
  console.log(
    `${file.split('/').pop()}: windows=${n}${
      exact
        ? `  float32: max|Δ|=${max32.toExponential(2)} flips=${flips32}`
        : ''
    }  float16 (shipped): max|Δ|=${max16.toExponential(2)} flips=${flips16} (${(
      (flips16 / n) * 100
    ).toFixed(
      3
    )} %)  ms/window: ts=${(tsMs / n).toFixed(2)} onnxruntime=${(ortMs / n).toFixed(2)}`
  );
  total.n += n;
  total.flips16 += flips16;
  total.max16 = Math.max(total.max16, max16);
  total.max32 = Math.max(total.max32, max32);
}
const ok = (!full || total.max32 < 1e-3) && total.flips16 / total.n < 0.001;
console.log(
  `TOTAL windows=${total.n}${
    full ? ` float32 max|Δ|=${total.max32.toExponential(2)} (limit 1e-3)` : ''
  } float16 flips=${total.flips16} = ${((total.flips16 / total.n) * 100).toFixed(3)} % (limit 0.1 %) → ${
    ok ? 'PASS' : 'FAIL'
  }`
);
process.exit(ok ? 0 : 1);
