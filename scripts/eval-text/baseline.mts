/**
 * Builds baseline runs for the eval set.
 *
 *   npx tsx scripts/eval-text/baseline.mts old
 *   npx tsx scripts/eval-text/baseline.mts cli <run> <command> [note ...]
 *
 * `old` copies the transcripts already next to the recordings (the long-form
 * path) into runs/old.
 *
 * `cli` runs `<command> transcribe <note> --no-copy -y --raw` for each note
 * (e.g. command = recmp3-next), keeps the transcript it wrote in runs/<run>,
 * and then leaves the recordings folder exactly as it found it: .txt, .json,
 * .prev.* and .raw.txt are snapshotted first and put back (or removed) after.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DIR =
  process.env.RECMP3_EVAL_DIR ??
  join(homedir(), '.cache', 'recmp3-dev', 'eval');
const REC =
  process.env.RECMP3_RECORDINGS ??
  join(homedir(), '.local', 'share', 'recmp3', 'recordings');
const [mode, run, command, ...only] = process.argv.slice(2);
const set = JSON.parse(readFileSync(join(DIR, 'set.json'), 'utf-8')) as {
  name: string;
  durationSec: number;
}[];
const sha = (p: string) =>
  createHash('sha256').update(readFileSync(p)).digest('hex');

if (mode === 'old') {
  const out = join(DIR, 'runs', 'old');
  mkdirSync(out, { recursive: true });
  for (const n of set) {
    // The backup made when the set was built wins over a transcript re-done since.
    const kept = join(DIR, 'originals', `${n.name}.txt`);
    const txt = existsSync(kept) ? kept : join(REC, `${n.name}.txt`);
    if (!existsSync(txt)) continue;
    copyFileSync(txt, join(out, `${n.name}.txt`));
    // The long-form path uploads the whole file: one request per 25 MB chunk (~13 min of WAV).
    writeFileSync(
      join(out, `${n.name}.meta.json`),
      JSON.stringify({ requests: Math.max(1, Math.ceil(n.durationSec / 780)) })
    );
  }
  console.log(`old: ${set.length} notes → ${out}`);
} else if (mode === 'cli' && run && command) {
  const out = join(DIR, 'runs', run);
  const snap = join(DIR, 'snapshots', run);
  mkdirSync(out, { recursive: true });
  mkdirSync(snap, { recursive: true });
  for (const n of set.filter((x) => !only.length || only.includes(x.name))) {
    // Everything the CLI may touch for this note; the folder must end exactly as it started.
    const touched = ['txt', 'json', 'prev.txt', 'prev.json', 'raw.txt'].map(
      (ext) => ({
        path: join(REC, `${n.name}.${ext}`),
        copy: join(snap, `${n.name}.${ext}`),
      })
    );
    const before = touched.map((f) => {
      if (!existsSync(f.path)) return null;
      copyFileSync(f.path, f.copy);
      return { hash: sha(f.path), mtime: statSync(f.path).mtime };
    });
    const txt = touched[0].path;
    const json = touched[1].path;
    const t0 = Date.now();
    const r = spawnSync(
      command,
      ['transcribe', n.name, '--no-copy', '-y', '--raw'],
      {
        encoding: 'utf-8',
        timeout: 30 * 60_000,
      }
    );
    const wallMs = Date.now() - t0;
    const wrote = existsSync(txt) && sha(txt) !== before[0]?.hash;
    if (wrote) {
      copyFileSync(txt, join(out, `${n.name}.txt`));
      let requests: number | undefined;
      let dropped: string[] = [];
      let model: string | undefined;
      if (existsSync(json) && sha(json) !== before[1]?.hash) {
        copyFileSync(json, join(out, `${n.name}.json`));
        const j = JSON.parse(readFileSync(json, 'utf-8')) as {
          model?: string;
          segments?: { dropped?: string; endpoint?: string }[];
        };
        requests = j.segments?.length;
        dropped = (j.segments ?? [])
          .filter((s) => s.dropped)
          .map((s) => s.dropped as string);
        model =
          [
            ...new Set(
              (j.segments ?? []).map((s) => s.endpoint).filter(Boolean)
            ),
          ].join('+') || j.model;
      }
      // A phrase lost to a quota or network error makes the transcript useless as a baseline.
      const failed = dropped.filter((d) => d.startsWith('error'));
      if (failed.length) {
        renameSync(
          join(out, `${n.name}.txt`),
          join(out, `${n.name}.incomplete.txt`)
        );
        console.error(
          `${n.name}: INCOMPLETE, ${failed.length} of ${requests} phrases failed (${failed[0].slice(0, 90)}); not scored`
        );
      }
      writeFileSync(
        join(out, `${n.name}.meta.json`),
        JSON.stringify({ requests, wallMs, dropped, model, exit: r.status })
      );
      console.log(
        `${n.name}: ok, ${requests ?? '?'} phrases, ${(wallMs / 1000).toFixed(1)} s, ${model ?? ''}${dropped.length ? `, dropped: ${dropped.join(' | ')}` : ''}`
      );
    } else {
      console.error(
        `${n.name}: no transcript written (exit ${r.status}): ${(r.stderr || r.stdout || '').trim().slice(-300)}`
      );
    }
    // Put every file back as it was; remove the ones this run created.
    touched.forEach((f, i) => {
      const was = before[i];
      if (was === null) {
        if (existsSync(f.path)) rmSync(f.path);
      } else if (!existsSync(f.path) || sha(f.path) !== was.hash) {
        copyFileSync(f.copy, f.path);
        utimesSync(f.path, was.mtime, was.mtime);
      }
      const now = existsSync(f.path) ? sha(f.path) : null;
      if (now !== (was?.hash ?? null))
        console.error(`!! ${f.path} is not as it was; its copy is in ${snap}`);
    });
  }
} else {
  console.error('usage: baseline.mts old | cli <run> <command> [note ...]');
  process.exit(2);
}
