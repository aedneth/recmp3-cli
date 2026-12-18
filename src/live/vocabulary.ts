import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { paths } from '../config/paths.js';

/**
 * Personal vocabulary: names and terms Whisper keeps mishearing. Whisper uses the
 * `prompt` as prior context, so listing the spellings steers it toward them; the
 * polish pass gets the same list to fix what still slipped through.
 *
 * Sources, merged: config `transcription.vocabulary` + `vocabulary.txt` in the
 * config dir (one term per line, `#` comments allowed, optional known
 * mishearings after a colon: `Claude Code: cloud code, clod code`).
 */
export function vocabularyFile(): string {
  return join(paths.config, 'vocabulary.txt');
}

/** A term and the wrong spellings the recognizer is known to give it. */
export interface VocabEntry {
  term: string;
  aliases: string[];
}

/**
 * One vocabulary line: `Term` or `Term: wrong spelling, another one`. The
 * aliases are always replaced by the term (the user wrote them down); `#`
 * starts a comment.
 */
export function parseVocabularyLine(line: string): VocabEntry | null {
  const clean = line.replace(/#.*/, '').trim();
  if (!clean) return null;
  const at = clean.indexOf(':');
  const term = (at < 0 ? clean : clean.slice(0, at)).trim();
  if (!term) return null;
  const aliases =
    at < 0
      ? []
      : clean
          .slice(at + 1)
          .split(',')
          .map((a) => a.trim())
          .filter(Boolean);
  return { term, aliases };
}

export function loadVocabularyEntries(fromConfig: string[] = []): VocabEntry[] {
  const lines = [...fromConfig];
  const file = vocabularyFile();
  if (existsSync(file)) lines.push(...readFileSync(file, 'utf-8').split('\n'));
  const byTerm = new Map<string, VocabEntry>();
  for (const line of lines) {
    const e = parseVocabularyLine(line);
    if (!e) continue;
    const had = byTerm.get(e.term);
    if (had) had.aliases = [...new Set([...had.aliases, ...e.aliases])];
    else byTerm.set(e.term, e);
  }
  return [...byTerm.values()];
}

/**
 * Learn from what the user fixed by hand while recording: each `heard -> meant`
 * swap becomes `meant: heard` in vocabulary.txt, so Whisper is steered to the
 * right spelling and polish replaces the wrong one next time.
 *
 * Aliases are always replaced, so only safe swaps are learned: the meant word
 * looks like a name or a term (has a capital letter or a digit) and the heard
 * word is at least 3 letters. Pairs already known are skipped. Returns the
 * lines it added.
 */
export function learnCorrections(
  pairs: Array<{ heard: string; meant: string }>
): string[] {
  const known = loadVocabularyEntries();
  const isKnown = (meant: string, heard: string) =>
    known.some(
      (e) =>
        e.term.toLowerCase() === meant.toLowerCase() &&
        (e.aliases.some((a) => a.toLowerCase() === heard.toLowerCase()) ||
          heard.toLowerCase() === e.term.toLowerCase())
    );
  const added: string[] = [];
  const seen = new Set<string>();
  for (const { heard, meant } of pairs) {
    if (!/[\p{Lu}\p{N}]/u.test(meant) || heard.length < 3) continue;
    if (/[:#,]/.test(meant) || /[:#,]/.test(heard)) continue;
    const key = `${meant.toLowerCase()}|${heard.toLowerCase()}`;
    if (seen.has(key) || isKnown(meant, heard)) continue;
    seen.add(key);
    added.push(`${meant}: ${heard}`);
  }
  if (added.length) {
    const file = vocabularyFile();
    mkdirSync(paths.config, { recursive: true });
    const lead =
      existsSync(file) && !readFileSync(file, 'utf-8').endsWith('\n')
        ? '\n'
        : '';
    appendFileSync(
      file,
      `${lead}${added.map((l) => `${l}  # learned from an edit`).join('\n')}\n`
    );
  }
  return added;
}

/** The terms alone, in file order (what the Whisper prompt gets). */
export function loadVocabulary(fromConfig: string[] = []): string[] {
  return loadVocabularyEntries(fromConfig).map((e) => e.term);
}

/**
 * Whisper prompt: the vocabulary plus the tail of what was already said
 * (continuity and punctuation style across cuts). No canned sentences: Whisper
 * echoes them back on unclear audio. It only reads the last ~224 tokens.
 */
export function buildWhisperPrompt(opts: {
  language?: string;
  vocabulary: string[];
  previous?: string;
}): string {
  let vocab = '';
  for (const t of opts.vocabulary) {
    if (vocab.length + t.length > 420) break;
    vocab += vocab ? `, ${t}` : t;
  }
  const tail = (opts.previous ?? '').slice(-140).replace(/^\S*\s/, '');
  return [vocab ? `${vocab}.` : '', tail].filter(Boolean).join(' ');
}

/** Map Whisper's verbose_json language names to ISO codes. */
export function languageCode(name?: string): string | undefined {
  if (!name) return undefined;
  const n = name.toLowerCase();
  if (n.length === 2) return n;
  const map: Record<string, string> = {
    spanish: 'es',
    english: 'en',
    portuguese: 'pt',
    french: 'fr',
    german: 'de',
    italian: 'it',
  };
  return map[n];
}
