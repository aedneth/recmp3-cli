import { describe, expect, it } from 'vitest';
import {
  buildWhisperPrompt,
  parseVocabularyLine,
} from '../../src/live/vocabulary.js';

describe('parseVocabularyLine', () => {
  it('reads a bare term', () => {
    expect(parseVocabularyLine('Norvex')).toEqual({
      term: 'Norvex',
      aliases: [],
    });
    expect(parseVocabularyLine('  Pop!_OS  ')).toEqual({
      term: 'Pop!_OS',
      aliases: [],
    });
  });

  it('reads the known mishearings after the colon', () => {
    expect(parseVocabularyLine('Claude Code: cloud code, clod code')).toEqual({
      term: 'Claude Code',
      aliases: ['cloud code', 'clod code'],
    });
  });

  it('skips comments and blank lines', () => {
    expect(parseVocabularyLine('# nombres')).toBeNull();
    expect(parseVocabularyLine('   ')).toBeNull();
    expect(parseVocabularyLine('Groq # el proveedor')).toEqual({
      term: 'Groq',
      aliases: [],
    });
  });
});

describe('buildWhisperPrompt', () => {
  it('lists the terms and then the tail of what was said', () => {
    const p = buildWhisperPrompt({
      vocabulary: ['Norvex', 'Skylance'],
      previous: 'y luego seguimos con el plan.',
    });
    expect(p.startsWith('Norvex, Skylance.')).toBe(true);
    expect(p.endsWith('el plan.')).toBe(true);
  });

  it('is empty with nothing to say', () => {
    expect(buildWhisperPrompt({ vocabulary: [] })).toBe('');
  });
});
