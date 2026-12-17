/**
 * Runs the segmenter over recordings and reports how it cuts them.
 *
 *   npx tsx scripts/eval-vad/eval.mts [options] <wav>...
 *
 *   --vad auto|silero|energy   detector (default auto)
 *   --min <s> --target <s> --max <s>   phrase length policy (defaults of the Segmenter)
 *   --baseline <segmenter.ts>  evaluate another Segmenter implementation instead, e.g.
 *                              `git show 06b05cb:src/live/segmenter.ts` saved next to a copy of wav.ts
 *   --json <file>              also write the numbers as JSON
 *
 * Recordings are private: nothing is uploaded, and only numbers are printed.
 *
 * Columns
 *   segs        phrases sent to Whisper              len    phrase length in seconds (min/median/p90/max)
 *   forced      phrases cut at the length ceiling instead of at a pause
 *   midSpeech   cuts where Silero still hears speech (mean score of the 5 windows around the cut ≥ 0.5)
 *   cutDb       level at the cut minus the local noise floor, dB (median/p90): high = cut inside sound
 *   sent        share of the audio that is sent      kept   share of Silero's speech windows inside a phrase
 *   req/min     requests per minute of audio         cpu    segmenter CPU per minute of audio
 */
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  Segmenter,
  type SegmenterOptions,
  type Utterance,
  frameDb,
} from '../../src/live/segmenter.ts';
import { SILERO_WINDOW, SileroVad } from '../../src/live/vad-silero.ts';
import { f1, home, pct, readWav } from './wav.mts';

const SR = 16000;
const WIN_SEC = SILERO_WINDOW / SR;

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const num = (name: string): number | undefined => {
  const v = opt(name);
  return v === undefined ? undefined : Number(v);
};
const options: SegmenterOptions = {};
const vad = opt('--vad');
if (vad) options.vad = vad as SegmenterOptions['vad'];
const min = num('--min');
const target = num('--target');
const max = num('--max');
if (min !== undefined) options.minSec = min;
if (target !== undefined) options.targetSec = target;
if (max !== undefined) options.maxSec = max;
const baseline = opt('--baseline');
const jsonOut = opt('--json');
if (args.length === 0) {
  console.error(
    'usage: eval.mts [--vad auto|silero|energy] [--min s] [--target s] [--max s] [--baseline segmenter.ts] [--json out.json] <wav>...'
  );
  process.exit(2);
}

interface AnySegmenter {
  push(samples: Int16Array): Utterance[];
  flush(): Utterance[];
  vadKind?: string;
}
let make: () => AnySegmenter = () => new Segmenter(options);
let label = `segmenter vad=${new Segmenter(options).vadKind} ${JSON.stringify(options)}`;
if (baseline) {
  const mod = await import(pathToFileURL(home(baseline)).href);
  make = () => new mod.Segmenter(options);
  label = `baseline ${baseline} ${JSON.stringify(options)}`;
}
console.log(label);

interface Row {
  file: string;
  durSec: number;
  segs: number;
  lens: number[];
  forced: number;
  cuts: number;
  midSpeech: number;
  cutDb: number[];
  sentSec: number;
  speechWins: number;
  speechKept: number;
  cpuMs: number;
}

function evaluate(file: string): Row {
  const pcm = readWav(home(file));
  const durSec = pcm.length / SR;

  // Reference labels: Silero speech score per 32 ms window, and level per window.
  const nWin = Math.floor(pcm.length / SILERO_WINDOW);
  const ref = new SileroVad();
  const score = new Float32Array(nWin);
  const db = new Float32Array(nWin);
  for (let k = 0; k < nWin; k++) {
    const win = pcm.subarray(k * SILERO_WINDOW, (k + 1) * SILERO_WINDOW);
    score[k] = ref.process(win);
    db[k] = frameDb(win);
  }

  const seg = make();
  const utts: Utterance[] = [];
  const t0 = process.cpuUsage();
  for (let o = 0; o < pcm.length; o += SR)
    utts.push(...seg.push(pcm.subarray(o, o + SR)));
  utts.push(...seg.flush());
  const cpu = process.cpuUsage(t0);

  const row: Row = {
    file: file.split('/').pop() ?? file,
    durSec,
    segs: utts.length,
    lens: [],
    forced: 0,
    cuts: 0,
    midSpeech: 0,
    cutDb: [],
    sentSec: 0,
    speechWins: 0,
    speechKept: 0,
    cpuMs: (cpu.user + cpu.system) / 1000,
  };
  const inside = new Uint8Array(nWin);
  utts.forEach((u, i) => {
    const len = u.samples.length / SR;
    const end = u.endSec ?? u.startSec + len;
    row.lens.push(len);
    row.sentSec += len;
    inside.fill(
      1,
      Math.floor(u.startSec / WIN_SEC),
      Math.min(nWin, Math.ceil(end / WIN_SEC))
    );
    const next = utts[i + 1];
    // The old segmenter does not say why it cut: its ceiling cuts land in the last third of 24 s.
    if (u.cut ? u.cut === 'max' : next !== undefined && len >= 15.8)
      row.forced++;
    if (i === utts.length - 1 && end >= durSec - 0.1) return; // end of file is not a cut
    // What the audio looks like at the cut.
    const c = Math.min(nWin - 1, Math.round(end / WIN_SEC));
    let p = 0;
    let e = 0;
    let m = 0;
    for (let k = c - 2; k <= c + 2; k++) {
      if (k < 0 || k >= nWin) continue;
      p += score[k];
      e += db[k];
      m++;
    }
    const around = Array.from(
      db.subarray(Math.max(0, c - 94), Math.min(nWin, c + 94))
    ); // ±3 s
    row.cuts++;
    if (p / m >= 0.5) row.midSpeech++;
    row.cutDb.push(e / m - pct(around, 0.1));
  });
  for (let k = 0; k < nWin; k++) {
    if (score[k] < 0.5) continue;
    row.speechWins++;
    if (inside[k]) row.speechKept++;
  }
  return row;
}

function line(name: string, r: Row): string {
  const share = (a: number, b: number) =>
    b > 0 ? `${f1((a / b) * 100)}%` : 'n/a';
  const lens = r.lens.length
    ? `${f1(Math.min(...r.lens))}/${f1(pct(r.lens, 0.5))}/${f1(pct(r.lens, 0.9))}/${f1(Math.max(...r.lens))}`
    : '-';
  return (
    `${name.padEnd(28)} dur=${f1(r.durSec / 60)}min segs=${r.segs} len=${lens}` +
    ` forced=${r.forced} (${share(r.forced, r.segs)}) midSpeech=${r.midSpeech}/${r.cuts} (${share(r.midSpeech, r.cuts)})` +
    ` cutDb=${f1(pct(r.cutDb, 0.5))}/${f1(pct(r.cutDb, 0.9))}` +
    ` sent=${share(r.sentSec, r.durSec)} kept=${share(r.speechKept, r.speechWins)}` +
    ` req/min=${f1(r.segs / (r.durSec / 60))} cpu=${f1(r.cpuMs / (r.durSec / 60) / 1000)}s/min`
  );
}

const rows: Row[] = [];
for (const file of args) {
  const r = evaluate(file);
  rows.push(r);
  console.log(line(r.file.replace(/^rec-|\.wav$/g, ''), r));
}
const total: Row = {
  file: 'TOTAL',
  durSec: 0,
  segs: 0,
  lens: [],
  forced: 0,
  cuts: 0,
  midSpeech: 0,
  cutDb: [],
  sentSec: 0,
  speechWins: 0,
  speechKept: 0,
  cpuMs: 0,
};
for (const r of rows) {
  total.durSec += r.durSec;
  total.segs += r.segs;
  total.lens.push(...r.lens);
  total.forced += r.forced;
  total.cuts += r.cuts;
  total.midSpeech += r.midSpeech;
  total.cutDb.push(...r.cutDb);
  total.sentSec += r.sentSec;
  total.speechWins += r.speechWins;
  total.speechKept += r.speechKept;
  total.cpuMs += r.cpuMs;
}
console.log(line(`TOTAL (${rows.length} files)`, total));
const short = total.lens.filter((l) => l < 2).length;
console.log(
  `phrases under 2 s: ${short} (${total.segs ? f1((short / total.segs) * 100) : 'n/a'}%)`
);
if (jsonOut)
  writeFileSync(
    home(jsonOut),
    JSON.stringify({ label, options, rows, total }, null, 1)
  );
