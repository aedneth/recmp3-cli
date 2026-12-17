import type { Utterance } from './segmenter.js';

/**
 * Output cleanup: filters for text Whisper invents rather than hears.
 */

/** Subtitle credits and video sign-offs from Whisper's YouTube training data. */
const RESIDUE = [
  /amara\.org/i,
  /subt[ií]tul(os|ado) (realizados |creados |hechos |en español )?(por|de) /i,
  /gracias por ver( el v[ií]deo)?/i,
  /suscr[ií]bete( al canal)?/i,
  /no olvides suscribirte/i,
  /thanks? (you )?for watching/i,
  /please subscribe/i,
  /m[aá]s informaci[oó]n www\./i,
];

/** A whole phrase that is only a courtesy or a sound label: «Gracias.», «¡Golpe!», «[Música]». */
const LONE =
  /^[\W_]*(gracias|thank you|m[uú]sica|music|golpe|aplausos|applause|risas|laughter|silencio|y|you)([\W_]+\1)*[\W_]*$/i;

/** Text that is subtitle residue wherever it appears (used to let polish delete it). */
export function isSubtitleResidue(text: string): boolean {
  return RESIDUE.some((re) => re.test(text));
}

/**
 * A phrase that is nothing but a sound label or a stock courtesy, however many
 * times repeated: what Whisper writes over knocks, music and room noise.
 */
export function isSoundLabel(text: string): boolean {
  return LONE.test(text.trim());
}

export function isHallucination(text: string, u: Utterance): boolean {
  if (!text) return false;
  const weak = u.speechSec < 1.5 || u.speechDb < -45;
  if (weak) return isSubtitleResidue(text) || isSoundLabel(text);
  // On solid speech only an unmistakable credit line goes; a lone «Gracias.» may be real.
  return (
    /amara\.org/i.test(text) ||
    /^[\W_]*(m[uú]sica|golpe|aplausos|risas)([\W_]+(m[uú]sica|golpe|aplausos|risas))*[\W_]*$/i.test(
      text.trim()
    )
  );
}

/** Whisper sometimes returns its own prompt on silence or unclear audio. */
export function echoesPrompt(text: string, prompt: string): boolean {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N} ]/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
  const t = norm(text);
  return t.length > 12 && norm(prompt).includes(t);
}

const key = (t: string) =>
  t
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]/g, '');

/**
 * Decoder loops: a phrase of `minWords` or more words said again right away
 * («en el caso de la en el caso de la», «Thank you. Thank you. Thank you.»
 * counts from two words when it repeats three times). The first copy stays.
 * Two-word echoes said twice («no llevaría, no llevaría») are how people talk
 * and are left alone.
 */
export function collapseRepeats(text: string, minWords = 3): string {
  // A long loop is first seen as pairs of pairs: repeat until nothing changes.
  let cur = text;
  for (let pass = 0; pass < 6; pass++) {
    const next = collapseOnce(cur, minWords);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function collapseOnce(text: string, minWords: number): string {
  const tokens = text.split(/\s+/).filter(Boolean);
  const keys = tokens.map(key);
  const out: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    let skipped = false;
    // Shortest period first: «Thank you.» ×4 is four copies of two words.
    const longest = Math.min(12, Math.floor((tokens.length - i) / 2));
    for (let n = 2; n <= longest && !skipped; n++) {
      const same = (from: number) => {
        for (let k = 0; k < n; k++)
          if (!keys[i + k] || keys[from + k] !== keys[i + k]) return false;
        return true;
      };
      let copies = 1;
      while (i + (copies + 1) * n <= tokens.length && same(i + copies * n))
        copies++;
      if (copies >= 2 && (n >= minWords || copies >= 3)) {
        // Keep the last copy's tokens: it carries the punctuation that closes the run.
        out.push(...tokens.slice(i + (copies - 1) * n, i + copies * n));
        i += copies * n;
        skipped = true;
      }
    }
    if (!skipped) out.push(tokens[i++]);
  }
  return tokens.length === out.length ? text : out.join(' ');
}
