import { Segmenter } from '../src/live/segmenter.js';
// Dev timing: how long decode + VAD segmentation of a file takes on this machine, with no network.
// npx tsx scripts/time-segmenter.ts <file>
import { decodeFile } from '../src/live/stream.js';

const file = process.argv[2];
let t = performance.now();
const pcm = await decodeFile(file);
const dec = performance.now() - t;
t = performance.now();
const seg = new Segmenter({ minSec: 16, targetSec: 24, maxSec: 30 });
let n = 0;
for (let o = 0; o < pcm.length; o += 16000)
  n += seg.push(pcm.subarray(o, o + 16000)).length;
n += seg.flush().length;
console.log(
  `audio ${(pcm.length / 16000).toFixed(0)} s · decode ${dec.toFixed(0)} ms · segment ${(performance.now() - t).toFixed(0)} ms · ${n} pieces`
);
