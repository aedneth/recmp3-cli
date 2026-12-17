/**
 * Runs the polish pass over an existing run and writes the result as a new run.
 *
 *   npx tsx scripts/eval-text/polish.mts <fromRun> <toRun> [--model <groq chat model>] [--no-llm] [--show]
 *
 * Uses the eval vocabulary (with its `Term: mishearing, …` aliases), never the
 * user's. `--no-llm` is the deterministic stage alone. `--show` prints what the
 * LLM proposed and the guard reverted.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getApiKey } from '../../src/config/load.ts';
import { polishDetailed } from '../../src/live/polish.ts';
import {
  type VocabEntry,
  parseVocabularyLine,
} from '../../src/live/vocabulary.ts';

const DIR =
  process.env.RECMP3_EVAL_DIR ??
  join(homedir(), '.cache', 'recmp3-dev', 'eval');
const argv = process.argv.slice(2);
const modelAt = argv.indexOf('--model');
const model = modelAt >= 0 ? argv[modelAt + 1] : undefined;
const noLlm = argv.includes('--no-llm');
const [from, to] = argv.filter(
  (a, i) => !a.startsWith('--') && (modelAt < 0 || i !== modelAt + 1)
);
if (!from || !to) {
  console.error(
    'usage: polish.mts <fromRun> <toRun> [--model m] [--no-llm] [--show]'
  );
  process.exit(2);
}

const entries = readFileSync(join(DIR, 'vocabulary.txt'), 'utf-8')
  .split('\n')
  .map(parseVocabularyLine)
  .filter((e): e is VocabEntry => e !== null);
const apiKey = noLlm ? undefined : ((await getApiKey('groq')) ?? undefined);
const set = JSON.parse(readFileSync(join(DIR, 'set.json'), 'utf-8')) as {
  name: string;
}[];
mkdirSync(join(DIR, 'runs', to), { recursive: true });

for (const n of set) {
  const src = join(DIR, 'runs', from, `${n.name}.txt`);
  if (!existsSync(src)) continue;
  const raw = readFileSync(src, 'utf-8').trim();
  // Re-running fills in the notes the rate limit skipped last time.
  const done = join(DIR, 'runs', to, `${n.name}.meta.json`);
  if (
    !noLlm &&
    existsSync(done) &&
    (!raw || JSON.parse(readFileSync(done, 'utf-8')).llmUsed)
  )
    continue;
  const t0 = Date.now();
  const r = await polishDetailed(raw, {
    apiKey,
    model,
    vocabulary: entries.map((e) => e.term),
    entries,
    llm: !noLlm,
    timeoutMs: 60_000,
    maxRetryWaitSec: 60,
  });
  const polishMs = Date.now() - t0;
  const metaPath = join(DIR, 'runs', from, `${n.name}.meta.json`);
  const meta = existsSync(metaPath)
    ? JSON.parse(readFileSync(metaPath, 'utf-8'))
    : {};
  writeFileSync(join(DIR, 'runs', to, `${n.name}.txt`), `${r.text}\n`);
  writeFileSync(
    join(DIR, 'runs', to, `${n.name}.meta.json`),
    JSON.stringify({
      ...meta,
      polishMs,
      llmUsed: r.llmUsed,
      edits: r.edits,
      reverted: r.reverted,
    })
  );
  console.log(
    `${n.name}: ${polishMs} ms, llm=${r.llmUsed}, ${JSON.stringify(r.edits)}`
  );
  if (argv.includes('--show'))
    for (const [a, b] of r.reverted)
      console.log(`    reverted: «${a}» → «${b}»`);
  if (!noLlm) await new Promise((res) => setTimeout(res, 2500)); // stay under the chat rate limit
}
