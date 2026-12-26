/**
 * Whole-file transcription of the eval notes with one model, as an extra
 * opinion for reviewing references or as a variant to score.
 *
 *   npx tsx scripts/eval-text/asr.mts <run> groq <model> [--lang es] [--prompt-vocab] [note ...]
 *   npx tsx scripts/eval-text/asr.mts <run> homelab <turbo|v3|model> [--lang es] [--mode clean|verbatim] [--prompt-vocab] [note ...]
 *
 * One request per note (each counts against the Groq daily quota). `homelab`
 * reads `baseUrl turboId v3Id` from ~/.cache/recmp3-dev/homelab-endpoint.txt.
 * Writes runs/<run>/<name>.txt, .json (segments with their confidence fields)
 * and .meta.json. Skips notes already done.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getApiKey } from '../../src/config/load.ts';
import { parseList } from './lib.ts';

const DIR =
  process.env.RECMP3_EVAL_DIR ??
  join(homedir(), '.cache', 'recmp3-dev', 'eval');
const REC =
  process.env.RECMP3_RECORDINGS ??
  join(homedir(), '.local', 'share', 'recmp3', 'recordings');
const argv = process.argv.slice(2);
const langAt = argv.indexOf('--lang');
const lang = langAt >= 0 ? argv[langAt + 1] : undefined;
const promptVocab = argv.includes('--prompt-vocab');
const modeAt = argv.indexOf('--mode');
const mode = modeAt >= 0 ? argv[modeAt + 1] : undefined;
const pos = argv.filter(
  (a, i) =>
    !a.startsWith('--') &&
    (langAt < 0 || i !== langAt + 1) &&
    (modeAt < 0 || i !== modeAt + 1)
);
const [run, where, modelArg, ...only] = pos;
if (!run || !where || !modelArg) {
  console.error(
    'usage: asr.mts <run> groq|homelab <model> [--lang es] [--prompt-vocab] [note ...]'
  );
  process.exit(2);
}

let baseUrl = 'https://api.groq.com/openai/v1';
let model = modelArg;
let token: string | undefined;
if (where === 'homelab') {
  const [url, turboId, v3Id] = readFileSync(
    join(homedir(), '.cache', 'recmp3-dev', 'homelab-endpoint.txt'),
    'utf-8'
  )
    .trim()
    .split(/\s+/);
  baseUrl = url;
  model = modelArg === 'turbo' ? turboId : modelArg === 'v3' ? v3Id : modelArg;
} else {
  token = (await getApiKey('groq')) ?? undefined;
}

const set = JSON.parse(readFileSync(join(DIR, 'set.json'), 'utf-8')) as {
  name: string;
}[];
const vocab = existsSync(join(DIR, 'vocabulary.txt'))
  ? parseList(readFileSync(join(DIR, 'vocabulary.txt'), 'utf-8'))
  : [];
const out = join(DIR, 'runs', run);
mkdirSync(out, { recursive: true });

for (const n of set.filter((x) => !only.length || only.includes(x.name))) {
  if (existsSync(join(out, `${n.name}.txt`))) continue;
  const form = new FormData();
  form.append(
    'file',
    new Blob([readFileSync(join(REC, `${n.name}.wav`))], { type: 'audio/wav' }),
    `${n.name}.wav`
  );
  form.append('model', model);
  form.append('response_format', 'verbose_json');
  form.append('temperature', '0');
  if (lang) form.append('language', lang);
  if (mode) form.append('transcript_mode', mode);
  if (promptVocab && vocab.length)
    form.append('prompt', `${vocab.slice(0, 40).join(', ')}.`);
  const t0 = Date.now();
  const res = await fetch(
    `${baseUrl.replace(/\/$/, '')}/audio/transcriptions`,
    {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: form,
      signal: AbortSignal.timeout(10 * 60_000),
    }
  );
  const left = res.headers.get('x-ratelimit-remaining-requests');
  if (!res.ok) {
    console.error(
      `${n.name}: HTTP ${res.status} ${(await res.text()).slice(0, 200)} (retry-after ${res.headers.get('retry-after') ?? '—'})`
    );
    if (res.status === 429) break;
    continue;
  }
  const j = (await res.json()) as {
    text?: string;
    language?: string;
    segments?: {
      start: number;
      end: number;
      text: string;
      avg_logprob?: number;
      no_speech_prob?: number;
      compression_ratio?: number;
    }[];
  };
  writeFileSync(join(out, `${n.name}.txt`), `${(j.text ?? '').trim()}\n`);
  writeFileSync(
    join(out, `${n.name}.json`),
    JSON.stringify({
      model,
      language: j.language,
      segments: (j.segments ?? []).map((s) => ({
        start: s.start,
        end: s.end,
        text: s.text,
        avg_logprob: s.avg_logprob,
        no_speech_prob: s.no_speech_prob,
        compression_ratio: s.compression_ratio,
      })),
    })
  );
  writeFileSync(
    join(out, `${n.name}.meta.json`),
    JSON.stringify({ requests: 1, wallMs: Date.now() - t0, model })
  );
  console.log(
    `${n.name}: ${(j.text ?? '').split(/\s+/).length} words, ${Date.now() - t0} ms${left ? `, ${left} requests left today` : ''}`
  );
}
