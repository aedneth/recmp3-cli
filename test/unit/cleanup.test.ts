import { describe, expect, it } from 'vitest';
import {
  collapseRepeats,
  echoesPrompt,
  isHallucination,
  isSoundLabel,
  isSubtitleResidue,
} from '../../src/live/cleanup.js';
import type { Utterance } from '../../src/live/segmenter.js';

const utt = (speechSec: number, speechDb = -20) =>
  ({
    index: 0,
    startSec: 0,
    samples: new Int16Array(0),
    speechSec,
    speechDb,
  }) as Utterance;

describe('subtitle residue', () => {
  it('knows the credits Whisper learned from YouTube', () => {
    for (const t of [
      'Subtítulos realizados por la comunidad de Amara.org',
      'Subtitulado por la comunidad de Amara.org',
      '¡Suscríbete al canal!',
      'Gracias por ver el video.',
      'Thanks for watching!',
    ])
      expect(isSubtitleResidue(t)).toBe(true);
  });

  it('does not flag ordinary speech', () => {
    expect(
      isSubtitleResidue(
        'agrega subtítulos al video y un botón para suscribirse'
      )
    ).toBe(false);
    expect(isSubtitleResidue('gracias por la ayuda')).toBe(false);
  });
});

describe('sound labels', () => {
  it('matches a phrase that is only a label or a stock courtesy, repeated or not', () => {
    for (const t of [
      '¡Golpe!',
      '¡Golpe! ¡Golpe!',
      'Música',
      '[Música]',
      'Thank you. Thank you. Thank you.',
      'Gracias.',
      'y',
    ])
      expect(isSoundLabel(t)).toBe(true);
  });

  it('does not match real sentences that contain those words', () => {
    expect(isSoundLabel('pon música de fondo')).toBe(false);
    expect(isSoundLabel('gracias, ahora sigue con el plan')).toBe(false);
    expect(isSoundLabel('y luego')).toBe(false);
  });
});

describe('isHallucination', () => {
  it('drops residue and labels on weak audio', () => {
    expect(isHallucination('Gracias por ver el video.', utt(0.8))).toBe(true);
    expect(isHallucination('Gracias.', utt(0.8))).toBe(true);
    expect(isHallucination('y', utt(3, -50))).toBe(true);
  });

  it('on solid speech only drops what nobody says', () => {
    expect(isHallucination('¡Golpe! ¡Golpe!', utt(15))).toBe(true);
    expect(
      isHallucination(
        'Subtítulos realizados por la comunidad de Amara.org',
        utt(15)
      )
    ).toBe(true);
    expect(isHallucination('Gracias.', utt(15))).toBe(false);
    expect(
      isHallucination('gracias por ver el video que te mandé', utt(15))
    ).toBe(false);
  });

  it('keeps empty and normal text', () => {
    expect(isHallucination('', utt(0.5))).toBe(false);
    expect(isHallucination('haz que cada página', utt(1.2))).toBe(false);
  });
});

describe('echoesPrompt', () => {
  it('spots text that is a piece of the prompt', () => {
    expect(
      echoesPrompt(
        'Claude Code, Opus, Sonnet',
        'Norvex, Skylance, Claude Code, Opus, Sonnet.'
      )
    ).toBe(true);
    expect(
      echoesPrompt('abre Claude Code', 'Norvex, Skylance, Claude Code, Opus.')
    ).toBe(false);
  });
});

describe('collapseRepeats', () => {
  it('keeps one copy of a looped phrase', () => {
    expect(
      collapseRepeats('enfocarnos en el caso de la en el caso de la')
    ).toBe('enfocarnos en el caso de la');
    expect(
      collapseRepeats(
        'en la situación de las personas que se han hecho en la situación de las personas que se han hecho en la'
      )
    ).toBe('en la situación de las personas que se han hecho en la');
    expect(collapseRepeats('Thank you. Thank you. Thank you. Thank you.')).toBe(
      'Thank you.'
    );
  });

  it('leaves the way people repeat themselves', () => {
    for (const t of [
      'solo que ese no llevaría, no llevaría isotipo',
      'me gusta, me gusta cómo se ve',
      'de que de que sea un estilo',
      'no, no estaría opuesto',
      'H1, H2, H3',
    ])
      expect(collapseRepeats(t)).toBe(t);
  });
});
