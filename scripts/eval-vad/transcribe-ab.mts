/**
 * End-to-end A/B of segmenter settings: cuts a recording, transcribes each phrase
 * on an OpenAI-compatible Whisper server, and scores the text against a reference.
 *
 *   npx tsx scripts/eval-vad/transcribe-ab.mts --endpoint http://host:8770/v1 --model <model> \
 *       [--ref reference.txt] [--baseline old/segmenter.ts] [--lang es] [--vocab "Name,Other"] \
 *       [--variant 'name:{"minSec":5,"maxSec":20}']... [--out dir] recording.wav
 *
 * Use a self-hosted server: cloud quotas are counted per request. The transcripts
 * are private, so only numbers are printed; the texts go to --out if given.
 *
 *   WER        word error rate against the reference (lower-cased, no punctuation)
 *   truncated  words that are a cut-off prefix of the reference word ("tambi" for "también")
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LiveTranscriber } from '../../src/live/engine.ts';
import {
  Segmenter,
  type SegmenterOptions,
  type Utterance,
} from '../../src/live/segmenter.ts';
import { f1, home, pct, readWav } from './wav.mts';

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const baseUrl = opt('--endpoint');
const model = opt('--model');
const refPath = opt('--ref');
const baseline = opt('--baseline');
const language = opt('--lang');
const vocabulary = (opt('--vocab') ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const outDir = opt('--out');
const extra: Array<[string, SegmenterOptions]> = [];
// --variant name:{"minSec":5,...} adds more settings to compare (repeatable).
for (let v = opt('--variant'); v; v = opt('--variant')) {
  const at = v.indexOf(':');
  extra.push([v.slice(0, at), JSON.parse(v.slice(at + 1))]);
}
const file = args[0];
if (!baseUrl || !model || !file) {
  console.error(
    'usage: transcribe-ab.mts --endpoint <baseUrl> --model <model> [--ref ref.txt] [--baseline segmenter.ts] [--lang es] [--vocab a,b] [--out dir] <wav>'
  );
  process.exit(2);
}

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);

/** Word-level edit distance with the substitutions it found. */
function align(ref: string[], hyp: string[]) {
  const n = ref.length;
  const m = hyp.length;
  const d = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = 0; i <= n; i++) d[i][0] = i;
  for (let j = 0; j <= m; j++) d[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      d[i][j] = Math.min(
        d[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1),
        d[i - 1][j] + 1,
        d[i][j - 1] + 1
      );
    }
  }
  const subs: Array<[string, string]> = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (d[i][j] === d[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1)) {
      if (ref[i - 1] !== hyp[j - 1]) subs.push([ref[i - 1], hyp[j - 1]]);
      i--;
      j--;
    } else if (d[i][j] === d[i - 1][j] + 1) i--;
    else j--;
  }
  return { errors: d[n][m], subs };
}

const pcm = readWav(home(file));
const ref = refPath ? words(readFileSync(home(refPath), 'utf8')) : null;
if (outDir) mkdirSync(home(outDir), { recursive: true });

interface Variant {
  name: string;
  make: () => { push(s: Int16Array): Utterance[]; flush(): Utterance[] };
}
const variants: Variant[] = [];
if (baseline) {
  const mod = await import(pathToFileURL(home(baseline)).href);
  variants.push({ name: 'baseline', make: () => new mod.Segmenter() });
}
const settings: Array<[string, SegmenterOptions]> = [
  ['server-3.5-20', { minSec: 3.5, maxSec: 20 }],
  ['cloud-12-18-26', { minSec: 12, targetSec: 18, maxSec: 26 }],
  ...extra,
];
for (const [name, o] of settings)
  variants.push({ name, make: () => new Segmenter(o) });

for (const v of variants) {
  const seg = v.make();
  const utts: Utterance[] = [];
  for (let o = 0; o < pcm.length; o += 16000)
    utts.push(...seg.push(pcm.subarray(o, o + 16000)));
  utts.push(...seg.flush());

  const tr = new LiveTranscriber({
    endpoints: [{ name: 'server', baseUrl, model, timeoutMs: 120_000 }],
    language,
    vocabulary,
  });
  tr.on('error', () => {});
  const t0 = Date.now();
  for (const u of utts) tr.add(u);
  await tr.drain();
  const wallSec = (Date.now() - t0) / 1000;
  const segments = tr.segments();
  const text = tr.committedText();
  const hyp = words(text);
  const lens = utts.map((u) => u.samples.length / 16000);
  const dropped = segments.filter((s) => s.dropped);
  let score = '';
  if (ref) {
    const { errors, subs } = align(ref, hyp);
    const truncated = subs.filter(
      ([r, h]) => h.length >= 3 && r.startsWith(h) && r.length - h.length <= 4
    );
    score = ` WER=${f1((errors / ref.length) * 100)}% (${errors} errors) truncated=${truncated.length}`;
  }
  console.log(
    `${v.name.padEnd(15)} phrases=${utts.length} len(med/max)=${f1(pct(lens, 0.5))}/${f1(
      Math.max(...lens)
    )}s words=${hyp.length}${ref ? `/${ref.length}` : ''}${score} dropped=${dropped.length}${
      dropped.length
        ? ` (${[...new Set(dropped.map((s) => s.dropped))].join('; ')})`
        : ''
    } wall=${f1(wallSec)}s`
  );
  if (outDir) {
    writeFileSync(join(home(outDir), `${v.name}.txt`), `${text}\n`);
    writeFileSync(
      join(home(outDir), `${v.name}.json`),
      JSON.stringify(segments, null, 1)
    );
  }
}
