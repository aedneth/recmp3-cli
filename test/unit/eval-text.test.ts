import { describe, expect, it } from 'vitest';
import {
  cer,
  countTerms,
  cutWords,
  nameCheck,
  refTokens,
  wer,
} from '../../scripts/eval-text/lib.js';

describe('eval-text: wer', () => {
  it('ignores case and punctuation but not accents', () => {
    expect(wer('Hola, ¿cómo estás?', 'hola como estás').errors).toBe(1);
    expect(wer('Hola, ¿cómo estás?', 'hola cómo estás').errors).toBe(0);
  });

  it('counts substitutions, deletions and insertions', () => {
    const r = wer('uno dos tres cuatro', 'uno dos cinco cuatro seis');
    expect([r.sub, r.del, r.ins, r.words]).toEqual([1, 0, 1, 4]);
  });

  it('treats [?…] spans as free: any word or none, and out of the word count', () => {
    const ref = 'la web de [?Decoflor] que va';
    expect(
      refTokens(ref)
        .filter((t) => t.optional)
        .map((t) => t.w)
    ).toEqual(['decoflor']);
    expect(wer(ref, 'la web de eco flor que va').errors).toBe(1); // one extra word
    expect(wer(ref, 'la web de decoflor que va').errors).toBe(0);
    expect(wer(ref, 'la web de que va').errors).toBe(0);
    expect(wer(ref, 'la web de que va').words).toBe(5);
  });

  it('reports runs of invented and dropped words', () => {
    const r = wer(
      'hola qué tal',
      'Kibakel, ElevenLabs, Cobody, Terecum, hola qué tal'
    );
    expect(r.inventedWords).toBe(4);
    expect(wer('uno dos tres cuatro cinco seis', 'uno seis').droppedWords).toBe(
      4
    );
  });

  it('scores an empty hypothesis as all deletions', () => {
    const r = wer('uno dos', '');
    expect([r.errors, r.del]).toEqual([2, 2]);
  });
});

describe('eval-text: cer', () => {
  it('counts character edits over normalized text', () => {
    expect(cer('Skylance', 'eskylanz')).toEqual({ errors: 3, chars: 8 });
  });
});

describe('eval-text: cutWords', () => {
  it('finds the stems the long-form path leaves behind', () => {
    const text =
      'tambi estaba viendo la versi pasada que te mostr y est limitando la tipograf, no me gust la informaci';
    expect(cutWords(text).map((c) => c.word)).toEqual([
      'tambi',
      'versi',
      'mostr',
      'est',
      'tipograf',
      'gust',
      'informaci',
    ]);
  });

  it('leaves complete words alone', () => {
    const text =
      'Si casi todo está bien, también la versión y la tipografía. Esta sesión, el taxi, el blog y el test.';
    expect(cutWords(text)).toEqual([]);
  });

  it('can forgive a recording that stops mid-word', () => {
    expect(cutWords('y luego la versi', { allowOpenEnd: true })).toEqual([]);
    expect(cutWords('y luego la versi')).toHaveLength(1);
  });
});

describe('eval-text: names', () => {
  it('counts the longest term first', () => {
    const c = countTerms('Claude Code y Claude, no cloud', [
      'Claude',
      'Claude Code',
    ]);
    expect(c.get('Claude Code')).toBe(1);
    expect(c.get('Claude')).toBe(1);
  });

  it('matches whole words only, any case', () => {
    expect(countTerms('opus Opus opusculo', ['Opus']).get('Opus')).toBe(2);
  });

  it('reports names said but written wrong', () => {
    const r = nameCheck(
      'la sesión de Claude en Norvex',
      'la sesión de cloud en Norbex',
      ['Claude', 'Norvex']
    );
    expect([r.said, r.right, r.unsaid]).toEqual([2, 0, 0]);
    expect(r.missed).toEqual(['Claude ×1', 'Norvex ×1']);
  });

  it('reports vocabulary names written that were never said (the polish bug)', () => {
    const r = nameCheck(
      'el escalón inclinado y Scale',
      'el Skylance y Skylance',
      ['Skylance']
    );
    expect(r.unsaid).toBe(2);
    expect(r.unsaidTerms).toEqual(['Skylance ×2']);
  });

  it('does not count extra names as unsaid', () => {
    const r = nameCheck('hola', 'hola Max', ['Norvex'], ['Max']);
    expect(r.unsaid).toBe(0);
  });
});
