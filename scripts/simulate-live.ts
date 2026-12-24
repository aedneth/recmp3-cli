// Dev: plays a recording into a LiveSession at real speed (no microphone) and
// reports how live it feels: preview updates, and the wait from the end of each
// phrase to its final text. npx tsx scripts/simulate-live.ts <file.wav> [seconds]
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config/load.js';
import { LiveSession } from '../src/live/session.js';
import {
  buildEndpoints,
  resolveLanguage,
  vocabulary,
} from '../src/live/setup.js';
import { decodeFile } from '../src/live/stream.js';

const [file, maxSecArg] = process.argv.slice(2);
const config = await loadConfig();
const endpoints = await buildEndpoints(config);
const pcm = await decodeFile(file);
const total = Math.min(pcm.length, Number(maxSecArg ?? 60) * 16000);
const session = new LiveSession({
  source: 'none',
  outputPath: join(mkdtempSync(join(tmpdir(), 'simlive-')), 'sim.wav'),
  endpoints,
  language: resolveLanguage(undefined, config),
  vocabulary: vocabulary(config),
  partials: true,
});
await session.writer.open();
// What start() wires up, minus the capture process.
const feed = (s: Int16Array) =>
  (session as unknown as { onPcm(s: Int16Array): void }).onPcm(s);

// Audio clock = what was fed so far (timers drift; the audio does not).
let fed = 0;
const audioNow = () => fed / 16000;
let previews = 0;
let lastPartial = '';
const finals = new Map<number, number>();
session.on('update', () => {
  const p = session.transcriber.partial;
  if (p && p !== lastPartial) {
    previews++;
    lastPartial = p;
  }
  for (const s of session.transcriber.segments())
    if (!finals.has(s.index)) finals.set(s.index, audioNow() - s.endSec);
});

const chunk = 1600; // 100 ms, like the capture stream
for (let o = 0; o < total; o += chunk) {
  feed(pcm.slice(o, Math.min(o + chunk, total)));
  fed = Math.min(o + chunk, total);
  await new Promise((r) => setTimeout(r, 100));
}
const stopAt = Date.now();
const r = await session.finish();
const waits = [...finals.values()].sort((a, b) => a - b);
const med = waits[Math.floor(waits.length / 2)] ?? 0;
console.log(
  JSON.stringify({
    endpoint: endpoints[0].name,
    kind: endpoints[0].kind,
    audio_s: +(total / 16000).toFixed(1),
    phrases: r.segments.length,
    previews,
    previews_per_min: +((previews / (total / 16000)) * 60).toFixed(1),
    phrase_end_to_final_median_s: +med.toFixed(2),
    phrase_end_to_final_max_s: +(waits.at(-1) ?? 0).toFixed(2),
    stop_to_text_ms: Date.now() - stopAt,
    clip_ratio: +session.clipRatio.toFixed(3),
    finals_from_preview: session.transcriber.reused,
  })
);
console.log(r.text.slice(0, 300));
