import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EditBuffer,
  lineOf,
  wordCorrections,
  wrapWithOffsets,
} from '../../src/live/edit-buffer.js';
import type { SegmentResult } from '../../src/live/engine.js';

const seg = (index: number, text: string): SegmentResult => ({
  index,
  startSec: index,
  endSec: index + 1,
  text,
});

describe('EditBuffer', () => {
  it('uses the transcriber text until the first edit', () => {
    const b = new EditBuffer();
    expect(b.active).toBe(false);
    expect(b.text([seg(0, 'hola'), seg(1, 'mundo.')])).toBe('hola mundo.');
  });

  it('keeps a fix while new phrases arrive at the end', () => {
    const b = new EditBuffer();
    b.begin([seg(0, 'trabajo en belora')]);
    b.backspaceWord();
    b.insert('Velora');
    expect(b.value).toBe('trabajo en Velora');
    const later = [seg(0, 'trabajo en belora'), seg(1, 'y en Tekko.')];
    expect(b.text(later)).toBe('trabajo en Velora y en Tekko.');
  });

  it('does not move the cursor when text is appended', () => {
    const b = new EditBuffer();
    b.begin([seg(0, 'uno dos')]);
    b.home();
    b.wordRight();
    const at = b.cursor;
    b.absorb([seg(0, 'uno dos'), seg(1, 'tres')]);
    expect(b.cursor).toBe(at);
    expect(b.value).toBe('uno dos tres');
  });

  it('waits for an earlier phrase before joining a later one', () => {
    const b = new EditBuffer();
    b.begin([seg(0, 'a')]);
    b.absorb([seg(0, 'a'), seg(2, 'c')]);
    expect(b.value).toBe('a');
    expect(b.tail([seg(0, 'a'), seg(2, 'c')])).toBe('c');
    b.absorb([seg(0, 'a'), seg(1, 'b'), seg(2, 'c')]);
    expect(b.value).toBe('a b c');
  });

  it('keeps text after a failed phrase in the final text', () => {
    const b = new EditBuffer();
    b.begin([seg(0, 'a')]);
    // phrase 1 never arrives (failed): the final text still has phrase 2
    expect(b.text([seg(0, 'a'), seg(2, 'c')])).toBe('a c');
  });

  it('skips dropped phrases and glues punctuation without a space', () => {
    const b = new EditBuffer();
    b.begin([seg(0, 'hola'), seg(1, ''), seg(2, ', ¿qué tal?')]);
    expect(b.value).toBe('hola, ¿qué tal?');
  });

  it('edits characters and words', () => {
    const b = new EditBuffer();
    b.begin([seg(0, 'abc def')]);
    b.left();
    b.backspace();
    expect(b.value).toBe('abc df');
    b.end();
    b.backspaceWord();
    expect(b.value).toBe('abc ');
    b.home();
    b.del();
    expect(b.value).toBe('bc ');
    b.insert('line\nbreak');
    expect(b.value).toBe('line breakbc ');
  });
});

describe('wrapWithOffsets', () => {
  it('wraps at spaces and keeps offsets', () => {
    const t = 'uno dos tres cuatro';
    const lines = wrapWithOffsets(t, 8);
    expect(lines.map((l) => l.text)).toEqual(['uno dos', 'tres', 'cuatro']);
    for (const l of lines)
      expect(t.slice(l.start, l.start + l.text.length)).toBe(l.text);
    expect(lineOf(lines, t.indexOf('cuatro'))).toBe(2);
  });

  it('cuts a word longer than the line', () => {
    expect(wrapWithOffsets('abcdefghij', 4).map((l) => l.text)).toEqual([
      'abcd',
      'efgh',
      'ij',
    ]);
  });

  it('gives the cursor a line after a trailing space', () => {
    const lines = wrapWithOffsets('abcd ', 4);
    expect(lineOf(lines, 5)).toBe(lines.length - 1);
  });
});

describe('wordCorrections', () => {
  it('finds one-to-one swaps', () => {
    expect(
      wordCorrections(
        'trabajo en belora con jorge.',
        'trabajo en Velora con Jorge.'
      )
    ).toEqual([{ heard: 'belora', meant: 'Velora' }]);
  });

  it('ignores deletions and rewritten passages', () => {
    expect(wordCorrections('eh bueno pues sí', 'sí')).toEqual([]);
    expect(wordCorrections('a b c d', 'a x y d')).toEqual([]);
  });
});

describe('learnCorrections', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('writes safe swaps to vocabulary.txt once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'recmp3-vocab-'));
    vi.stubEnv('RECMP3_CONFIG_DIR', join(dir, 'recmp3'));
    vi.resetModules();
    const { learnCorrections, vocabularyFile } = await import(
      '../../src/live/vocabulary.js'
    );
    mkdirSync(join(dir, 'recmp3'), { recursive: true });
    writeFileSync(vocabularyFile(), 'Tekko: teco');
    const added = learnCorrections([
      { heard: 'belora', meant: 'Velora' },
      { heard: 'belora', meant: 'Velora' },
      { heard: 'teco', meant: 'Tekko' }, // already known
      { heard: 'la', meant: 'El' }, // heard too short
      { heard: 'casa', meant: 'cosa' }, // not a name or term
    ]);
    expect(added).toEqual(['Velora: belora']);
    const file = readFileSync(vocabularyFile(), 'utf-8');
    expect(file).toBe('Tekko: teco\nVelora: belora  # learned from an edit\n');
    expect(learnCorrections([{ heard: 'belora', meant: 'Velora' }])).toEqual(
      []
    );
  });
});
