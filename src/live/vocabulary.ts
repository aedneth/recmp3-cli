import { existsSync, readFileSync } from 'node:fs';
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
