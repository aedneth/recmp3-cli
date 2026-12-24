// Dev: how long the LLM polish takes on a transcript. npx tsx scripts/time-polish.ts <file.txt>
import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/config/load.js';
import { makePolisher } from '../src/live/finalize.js';

const text = readFileSync(process.argv[2], 'utf8').trim();
const config = await loadConfig();
const polish = await makePolisher(config, false, 'es');
if (!polish) {
  console.log('polish disabled');
  process.exit(0);
}
for (const n of [300, 1500]) {
  const t0 = Date.now();
  await polish(text.slice(0, n));
  console.log(`${n} chars: ${Date.now() - t0} ms`);
}
