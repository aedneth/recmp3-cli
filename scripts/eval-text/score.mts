/**
 * Scores transcript runs against the reviewed references.
 *
 *   npx tsx scripts/eval-text/score.mts [run ...] [--notes] [--diff]
 *
 * The eval set is private speech and lives outside the repo, in
 * ~/.cache/recmp3-dev/eval (override with RECMP3_EVAL_DIR):
 *   set.json              [{ name, kind: "bug"|"es"|"en"|"noise", durationSec }]
 *   vocabulary.txt        personal names and terms, one per line
 *   refs/<name>.txt       reference transcript; `[?…]` marks spans the reviewer could not settle
 *   refs/<name>.names     other names said in that note (optional)
 *   runs/<run>/<name>.txt hypothesis; <name>.meta.json may hold { requests, wallMs }
 *
 * Columns: WER and CER (Spanish notes, English notes), cut words, names
 * right / said, vocabulary names written but not said, words in invented
 * runs, words on the noise-only file, and requests per minute of audio.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cer, cutWords, nameCheck, parseList, wer, words } from './lib.ts';

interface Note {
  name: string;
  kind: 'bug' | 'es' | 'en' | 'noise';
  durationSec: number;
}

const DIR =
  process.env.RECMP3_EVAL_DIR ??
  join(homedir(), '.cache', 'recmp3-dev', 'eval');
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const wanted = args.filter((a) => !a.startsWith('--'));

const set = JSON.parse(readFileSync(join(DIR, 'set.json'), 'utf-8')) as Note[];
// A vocabulary line may carry known mishearings after a colon; only the term is checked.
const vocabulary = existsSync(join(DIR, 'vocabulary.txt'))
  ? parseList(readFileSync(join(DIR, 'vocabulary.txt'), 'utf-8')).map((l) =>
      l.split(':')[0].trim()
    )
  : [];
const runs = (
  wanted.length ? wanted : readdirSync(join(DIR, 'runs')).sort()
).filter((r) => existsSync(join(DIR, 'runs', r)));

const pct = (a: number, b: number) =>
  b ? `${((100 * a) / b).toFixed(1)}%` : '—';
const pad = (s: string | number, n: number) => String(s).padStart(n);

console.log(
  `eval set: ${set.length} notes · vocabulary: ${vocabulary.length} terms · ${DIR}`
);
console.log(
  `${'run'.padEnd(22)}${pad('WER es', 8)}${pad('CER es', 8)}${pad('WER en', 8)}${pad('cut', 5)}${pad('names', 8)}${pad('vocab', 8)}${pad('unsaid', 7)}${pad('invented', 9)}${pad('noise', 6)}${pad('req/min', 8)}${pad('notes', 6)}`
);

for (const run of runs) {
  const t = {
    es: { e: 0, n: 0, ce: 0, cn: 0 },
    en: { e: 0, n: 0 },
    cut: 0,
    said: 0,
    right: 0,
    vsaid: 0,
    vright: 0,
    polishMs: [] as number[],
    unsaid: 0,
    invented: 0,
    noise: 0,
    noiseSeen: false,
    requests: 0,
    audioSec: 0,
    notes: 0,
  };
  const lines: string[] = [];
  for (const note of set) {
    const hypPath = join(DIR, 'runs', run, `${note.name}.txt`);
    const refPath = join(DIR, 'refs', `${note.name}.txt`);
    if (!existsSync(hypPath) || !existsSync(refPath)) continue;
    const hyp = readFileSync(hypPath, 'utf-8').trim();
    const ref = readFileSync(refPath, 'utf-8').trim();
    t.notes++;
    const metaPath = join(DIR, 'runs', run, `${note.name}.meta.json`);
    const meta = existsSync(metaPath)
      ? (JSON.parse(readFileSync(metaPath, 'utf-8')) as { requests?: number })
      : {};
    if (meta.requests != null) {
      t.requests += meta.requests;
      t.audioSec += note.durationSec;
    }
    if (note.kind === 'noise') {
      t.noise += words(hyp).length;
      t.noiseSeen = true;
      lines.push(
        `    ${note.name}  noise  words=${words(hyp).length}  req=${meta.requests ?? '?'}`
      );
      continue;
    }
    const w = wer(ref, hyp);
    const c = cer(ref, hyp);
    const namesPath = join(DIR, 'refs', `${note.name}.names`);
    const extra = existsSync(namesPath)
      ? parseList(readFileSync(namesPath, 'utf-8'))
      : [];
    const names = nameCheck(ref, hyp, vocabulary, extra);
    // The bug clip ends mid-sentence by design; other notes may too.
    const cuts =
      note.kind === 'en' ? [] : cutWords(hyp, { allowOpenEnd: true });
    if (note.kind === 'en') {
      t.en.e += w.errors;
      t.en.n += w.words;
    } else {
      t.es.e += w.errors;
      t.es.n += w.words;
      t.es.ce += c.errors;
      t.es.cn += c.chars;
    }
    t.cut += cuts.length;
    t.vsaid += names.vocabSaid;
    t.vright += names.vocabRight;
    t.said += names.said;
    t.right += names.right;
    t.unsaid += names.unsaid;
    t.invented += w.inventedWords;
    lines.push(
      `    ${note.name}  ${note.kind.padEnd(3)}  WER ${pct(w.errors, w.words)} (S${w.sub} D${w.del} I${w.ins})  cut=${cuts.length}  names ${names.right}/${names.said}  unsaid=${names.unsaid}  invented=${w.inventedWords}  dropped=${w.droppedWords}  req=${meta.requests ?? '?'}`
    );
    if (cuts.length)
      lines.push(`        cut: ${cuts.map((x) => x.word).join(' ')}`);
    if (names.missed.length)
      lines.push(`        missed: ${names.missed.join(', ')}`);
    if (names.unsaidTerms.length)
      lines.push(`        unsaid: ${names.unsaidTerms.join(', ')}`);
    if (flags.has('--diff')) lines.push(`        ${w.diff.join(' ')}`);
  }
  if (!t.notes) continue;
  console.log(
    `${run.padEnd(22)}${pad(pct(t.es.e, t.es.n), 8)}${pad(pct(t.es.ce, t.es.cn), 8)}${pad(pct(t.en.e, t.en.n), 8)}${pad(t.cut, 5)}${pad(`${t.right}/${t.said}`, 8)}${pad(`${t.vright}/${t.vsaid}`, 8)}${pad(t.unsaid, 7)}${pad(t.invented, 9)}${pad(t.noiseSeen ? t.noise : '—', 6)}${pad(t.audioSec ? (t.requests / (t.audioSec / 60)).toFixed(1) : '—', 8)}${pad(t.notes, 6)}`
  );
  if (flags.has('--notes') || flags.has('--diff'))
    for (const l of lines) console.log(l);
}
