import { describe, expect, it } from 'vitest';
import {
  type PolishReport,
  mergeSafeEdits,
  polishDetailed,
  soundKey,
  soundSimilarity,
  vocabularyPass,
} from '../../src/live/polish.js';
import type { VocabEntry } from '../../src/live/vocabulary.js';

const vocab: VocabEntry[] = [
  { term: 'Norvex', aliases: [] },
  { term: 'Skylance', aliases: [] },
  { term: 'Claude', aliases: [] },
  { term: 'Claude Code', aliases: ['cloud code', 'clod code'] },
  { term: 'Codex', aliases: [] },
  { term: 'ElevenLabs', aliases: [] },
  { term: 'Nimbus Tech', aliases: ['Nimbus Tec'] },
  { term: 'YCloud', aliases: [] },
  { term: 'Cursor', aliases: [] },
  { term: 'AI-native', aliases: [] },
  { term: 'Buzz', aliases: [] },
];

const merge = (raw: string, fixed: string) => {
  const report: Pick<PolishReport, 'edits' | 'reverted' | 'distrusted'> = {
    edits: {},
    reverted: [],
  };
  return { text: mergeSafeEdits(raw, fixed, vocab, report), report };
};

describe('sound of a word', () => {
  it('hears the spellings Whisper gives a name as the name', () => {
    expect(soundKey('Norbex')).toBe(soundKey('Norvex'));
    expect(soundKey('eskylanz')).toBe(soundKey('Skylance').replace(/e$/, ''));
    expect(soundSimilarity('eskylanz', 'Skylance')).toBe(1);
    expect(soundSimilarity('cloud', 'Claude')).toBeGreaterThanOrEqual(0.65);
  });

  it('keeps different words apart', () => {
    expect(soundSimilarity('escalón inclinado', 'Skylance')).toBeLessThan(0.65);
    expect(soundSimilarity('Scale', 'Skylance')).toBeLessThan(0.65);
    expect(soundSimilarity('Chill AI', 'Skylance')).toBeLessThan(0.65);
    expect(soundSimilarity('Cobody', 'Codex')).toBeLessThan(0.65);
  });
});

describe('vocabularyPass (no LLM)', () => {
  it('replaces spellings that sound exactly like a long term', () => {
    expect(
      vocabularyPass('lo que Norbex instala, y norbex también.', vocab)
    ).toBe('lo que Norvex instala, y Norvex también.');
    expect(vocabularyPass('la palabra de eskylanz, ¿verdad?', vocab)).toBe(
      'la palabra de Skylance, ¿verdad?'
    );
  });

  it('applies the mishearings the user listed', () => {
    expect(
      vocabularyPass('abre cloud code y el reporte de NIMBUS TEC.', vocab)
    ).toBe('abre Claude Code y el reporte de Nimbus Tech.');
  });

  it('joins words that spell a term', () => {
    expect(vocabularyPass('usa eleven labs para la voz', vocab)).toBe(
      'usa ElevenLabs para la voz'
    );
    expect(vocabularyPass('una agencia AI Native', vocab)).toBe(
      'una agencia AI-native'
    );
  });

  it('never turns common words into names', () => {
    const text =
      'mueve el cursor, toma el bus y sube todo a la cloud de Google y cloud functions';
    expect(vocabularyPass(text, vocab)).toBe(text);
    // «codecs» sounds like Codex, but the term is too short to trust the sound alone.
    expect(vocabularyPass('los codecs de video', vocab)).toBe(
      'los codecs de video'
    );
    expect(vocabularyPass('el escalón inclinado y Scale', vocab)).toBe(
      'el escalón inclinado y Scale'
    );
  });

  it('does not join across punctuation', () => {
    expect(vocabularyPass('once, eleven. Labs is next', vocab)).toBe(
      'once, eleven. Labs is next'
    );
  });

  it('collapses a phrase the decoder looped on', () => {
    expect(
      vocabularyPass('enfocarnos en el caso de la en el caso de la empresa', [])
    ).toBe('enfocarnos en el caso de la empresa');
  });

  it('leaves text alone when there is nothing to fix', () => {
    const text =
      'Sin embargo, quiero que todo esto lo centralices en un documento.';
    expect(vocabularyPass(text, vocab)).toBe(text);
  });
});

describe('mergeSafeEdits', () => {
  it('takes punctuation, casing and accents', () => {
    const { text } = merge(
      'las opciones que me diste de hecho me gusta como se ve tambien',
      'Las opciones que me diste, de hecho, me gusta cómo se ve también.'
    );
    expect(text).toBe(
      'Las opciones que me diste, de hecho, me gusta cómo se ve también.'
    );
  });

  it('completes cut words', () => {
    const { text, report } = merge(
      'tambi estaba viendo la versi pasada que te mostr y est bien',
      'También estaba viendo la versión pasada que te mostré y está bien.'
    );
    expect(text).toBe(
      'También estaba viendo la versión pasada que te mostré y está bien.'
    );
    expect(report.edits['cut-word']).toBe(4);
  });

  it('accepts vocabulary swaps that sound like what was written', () => {
    const { text, report } = merge(
      'delegárselo a la sesión de cloud y a cloud design en NIMBUS TEC',
      'delegárselo a la sesión de Claude y a Claude Design en Nimbus Tech'
    );
    expect(text).toBe(
      'delegárselo a la sesión de Claude y a Claude Design en Nimbus Tech'
    );
    expect(report.edits.vocabulary).toBe(3);
  });

  it('reverts vocabulary swaps that do not sound alike (the Skylance bug)', () => {
    const raw =
      'me gusta el escalón inclinado, también Scale y Chill AI, y Cobody';
    const { text, report } = merge(
      raw,
      'Me gusta el Skylance, también Skylance y Skylance, y Codex.'
    );
    expect(text).not.toMatch(/Skylance|Codex/);
    expect(text).toContain('escalón inclinado');
    expect(text).toContain('Scale');
    expect(text).toContain('Chill AI');
    expect(text).toContain('Cobody');
    expect(report.reverted.length).toBeGreaterThan(0);
  });

  it('never adds words', () => {
    const { text } = merge(
      'quiero que hagas un handoff con todo mi',
      'Quiero que hagas un handoff con toda la información que necesitas.'
    );
    expect(text).toBe('Quiero que hagas un handoff con todo mi');
  });

  it('keeps fillers and wording the model tried to clean up', () => {
    const { text } = merge(
      'o sea pues encontrar las nuevas prácticas bueno',
      'Encontrar las mejores prácticas.'
    );
    expect(text).toBe('o sea pues encontrar las nuevas prácticas bueno');
  });

  it('reverts grammar touch-ups and synonyms word by word, keeping good neighbours', () => {
    const { text } = merge(
      'la mayoria de startups lo que hace es crear su tipografia',
      'La mayoría de empresas lo que hacen es crear su tipografía.'
    );
    expect(text).toBe(
      'La mayoría de startups lo que hace es crear su tipografía.'
    );
  });

  it('removes an immediate duplicate and subtitle residue, nothing else', () => {
    expect(
      merge('no me gusta la la tipografía', 'No me gusta la tipografía.').text
    ).toBe('No me gusta la tipografía.');
    expect(
      merge('eso es todo ¡Suscríbete al canal!', 'Eso es todo.').text
    ).toBe('Eso es todo.');
    expect(merge('eso es todo y nada más', 'Eso es todo.').text).toBe(
      'Eso es todo y nada más'
    );
  });

  it('strips markdown whatever the model does', () => {
    const { text } = merge(
      'la palabra de eskylanz y el isotipo',
      '- La palabra de **Skylance** y el `isotipo`.\n\n## Notas'
    );
    expect(text).toBe('La palabra de Skylance y el isotipo.');
  });

  it('accepts small spelling slips but not translation', () => {
    expect(
      merge(
        'la táctica de estar yo puesto funciona',
        'La táctica de estaría opuesto funciona.'
      ).text
    ).toBe('La táctica de estaría opuesto funciona.');
  });

  it('drops the whole rewrite when the model translated or rewrote', () => {
    const raw =
      'What happens when you put Claude in charge of improving its own skills? Google tried it and these were the results.';
    const fixed =
      '¿Qué pasa cuando pones a Claude a cargo de mejorar sus propias habilidades? Google lo intentó y estos fueron los resultados.';
    const { text, report } = merge(raw, fixed);
    expect(text).toBe(raw);
    expect(report.distrusted).toBe(1);
  });

  it('returns the raw text for an empty rewrite', () => {
    expect(merge('hola qué tal', '   ').text).toBe('hola qué tal');
  });
});

describe('polishDetailed without a key', () => {
  it('runs the deterministic stage only and reports it', async () => {
    const r = await polishDetailed('todo lo que Norbex instala', {
      vocabulary: [],
      entries: vocab,
    });
    expect(r.text).toBe('todo lo que Norvex instala');
    expect(r.llmUsed).toBe(false);
    expect(r.edits.vocabulary).toBe(1);
  });

  it('keeps empty text empty', async () => {
    expect(
      (await polishDetailed('  ', { vocabulary: [], entries: vocab })).text
    ).toBe('  ');
  });
});
