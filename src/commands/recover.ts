import { existsSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import pc from 'picocolors';
import type { AgentContext } from '../agent/context.js';
import { loadConfig, recordingDirOf } from '../config/load.js';
import { ensureUploadConsent } from '../consent.js';
import { InputError } from '../errors.js';
import { makePolisher, saveTranscript } from '../live/finalize.js';
import { type RecoverCandidate, findRecoverable } from '../live/recover.js';
import { transcribeFileLive } from '../live/session.js';
import { buildEndpoints, resolveLanguage, vocabulary } from '../live/setup.js';
import { repairWavHeader } from '../live/wav.js';
import { transcriptPath } from '../output/filenames.js';

export interface RecoverOptions {
  dryRun?: boolean;
  last?: string | number;
  dir?: string;
  lang?: string;
  provider?: string;
  raw?: boolean;
}

interface Outcome {
  stem: string;
  reason: string;
  status: 'recovered' | 'kept-partial' | 'failed' | 'dry-run';
  transcriptPath?: string;
  words?: number;
  error?: string;
}

const words = (t: string) => t.split(/\s+/).filter(Boolean).length;

/** Transcribe every recording left without a transcript, keeping partial text on failure. */
export async function runRecover(
  opts: RecoverOptions,
  ctx: AgentContext
): Promise<void> {
  const config = await loadConfig();
  const dir = opts.dir ?? recordingDirOf(config);
  const last = opts.last === undefined ? undefined : Number(opts.last);
  if (last !== undefined && (!Number.isInteger(last) || last < 1))
    throw new InputError('--last expects a positive integer.');

  const found = await findRecoverable(dir, { last });
  if (found.length === 0) {
    ctx.note(pc.green('✓ Nothing to recover.\n'));
    ctx.ok('recover', { dir, recovered: [] }, () => {});
    return;
  }

  const outcomes: Outcome[] = [];
  if (opts.dryRun) {
    for (const c of found) {
      ctx.note(
        `  ${c.reason.padEnd(13)} ${c.audioPath ?? c.partialPath}  ${(c.sizeBytes / 1024).toFixed(0)} KB\n`
      );
      outcomes.push({ stem: c.stem, reason: c.reason, status: 'dry-run' });
    }
    ctx.note(pc.gray(`  ${found.length} recording(s) would be recovered.\n`));
    ctx.ok('recover', { dir, dryRun: true, recovered: outcomes }, () => {});
    return;
  }

  const endpoints = await buildEndpoints(config, opts.provider);
  if (endpoints.some((e) => e.name !== 'server'))
    await ensureUploadConsent(ctx);
  const language = resolveLanguage(opts.lang, config);
  const polish = await makePolisher(config, opts.raw, language);

  let n = 0;
  for (const c of found) {
    n++;
    ctx.note(pc.cyan(`  [${n}/${found.length}] ${c.stem} (${c.reason})\n`));
    const o = await recoverOne(c, {
      endpoints,
      language,
      vocabulary: vocabulary(config),
      polish,
    });
    outcomes.push(o);
    ctx.note(
      o.status === 'recovered'
        ? `${pc.green('✓')} ${o.transcriptPath} (${o.words} words)\n`
        : o.status === 'kept-partial'
          ? pc.yellow(
              `  kept the partial text → ${o.transcriptPath} (${o.error ?? 'no new text'})\n`
            )
          : pc.red(`✗ ${o.error ?? 'failed'}\n`)
    );
  }

  const ok = outcomes.filter((o) => o.status !== 'failed').length;
  ctx.note(pc.gray(`  ${ok}/${outcomes.length} recovered.\n`));
  ctx.ok('recover', { dir, recovered: outcomes }, () => {});
}

async function recoverOne(
  c: RecoverCandidate,
  t: {
    endpoints: Awaited<ReturnType<typeof buildEndpoints>>;
    language?: string;
    vocabulary: string[];
    polish?: (text: string) => Promise<string>;
  }
): Promise<Outcome> {
  const base = { stem: c.stem, reason: c.reason };
  const partial =
    c.partialPath && existsSync(c.partialPath)
      ? (await readFile(c.partialPath, 'utf-8')).trim()
      : '';

  // Only a journal is left: it is the transcript.
  if (!c.audioPath) {
    const journal = c.partialPath ?? '';
    const txt = journal.replace(/\.partial\.txt$/, '.txt');
    await rename(journal, txt);
    return {
      ...base,
      status: 'kept-partial',
      transcriptPath: txt,
      words: words(partial),
      error: 'audio missing',
    };
  }

  const audioPath = c.audioPath;
  const keepPartial = async (error?: string): Promise<Outcome> => {
    if (!partial)
      return { ...base, status: 'failed', error: error ?? 'no text' };
    const txt = transcriptPath(audioPath, 'txt');
    await writeFile(txt, `${partial}\n`, 'utf-8');
    if (c.partialPath) await rm(c.partialPath, { force: true });
    return {
      ...base,
      status: 'kept-partial',
      transcriptPath: txt,
      words: words(partial),
      error,
    };
  };

  try {
    if (/\.wav$/i.test(audioPath)) await repairWavHeader(audioPath);
    const r = await transcribeFileLive(audioPath, {
      endpoints: t.endpoints,
      language: t.language,
      vocabulary: t.vocabulary,
    });
    // A failed or shorter transcription never replaces a richer journal.
    if (partial && (!r.text || (r.errors && words(r.text) < words(partial))))
      return keepPartial(r.errors);
    if (!r.text)
      return {
        ...base,
        status: 'failed',
        error: r.errors ?? 'no speech detected',
      };
    const text = t.polish ? await t.polish(r.text).catch(() => r.text) : r.text;
    const path = await saveTranscript(audioPath, {
      text,
      raw: r.text,
      polished: text !== r.text,
      segments: r.segments,
      language: r.language,
      model: t.endpoints.map((e) => `${e.name}:${e.model}`).join(' > '),
      durationSec: r.durationSec,
    });
    if (c.partialPath) await rm(c.partialPath, { force: true });
    return {
      ...base,
      status: 'recovered',
      transcriptPath: path,
      words: words(text),
    };
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err))
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    return keepPartial(msg.at(-1));
  }
}
