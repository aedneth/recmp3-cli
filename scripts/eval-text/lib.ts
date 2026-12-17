/**
 * Text-quality metrics for the dictation eval. Pure functions, no I/O.
 *
 * Reference transcripts may mark spans the reviewer could not settle as
 * `[?some words]`: those words are optional wildcards (any hypothesis word, or
 * none, matches them at no cost) and are left out of the word count.
 */

export interface RefToken {
  w: string;
  optional: boolean;
}

function stripPunct(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Lowercase, punctuation out, accents kept (a missing accent is an error in Spanish). */
export function words(text: string): string[] {
  const n = stripPunct(text);
  return n ? n.split(' ') : [];
}

export function refTokens(ref: string): RefToken[] {
  const out: RefToken[] = [];
  const re = /\[\?([^\]]*)\]/g;
  let last = 0;
  for (let m = re.exec(ref); m; m = re.exec(ref)) {
    for (const w of words(ref.slice(last, m.index)))
      out.push({ w, optional: false });
    for (const w of words(m[1])) out.push({ w, optional: true });
    last = m.index + m[0].length;
  }
  for (const w of words(ref.slice(last))) out.push({ w, optional: false });
  return out;
}

/** The reference with its `[?…]` marks removed (the reviewer's best guess stays). */
export function refPlain(ref: string): string {
  return ref.replace(/\[\?([^\]]*)\]/g, '$1');
}

export interface WerResult {
  errors: number;
  words: number;
  sub: number;
  del: number;
  ins: number;
  /** Words inside runs of 4 or more inserted words: text that was never said. */
  inventedWords: number;
  /** Words inside runs of 4 or more deleted words: speech that went missing. */
  droppedWords: number;
  diff: string[];
}

export function wer(ref: string, hyp: string): WerResult {
  const r = refTokens(ref);
  const h = words(hyp);
  const n = r.length;
  const m = h.length;
  const cost: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0)
  );
  for (let j = 1; j <= m; j++) cost[0][j] = j;
  for (let i = 1; i <= n; i++) {
    const opt = r[i - 1].optional;
    cost[i][0] = cost[i - 1][0] + (opt ? 0 : 1);
    for (let j = 1; j <= m; j++) {
      const sub = cost[i - 1][j - 1] + (opt || r[i - 1].w === h[j - 1] ? 0 : 1);
      const del = cost[i - 1][j] + (opt ? 0 : 1);
      const ins = cost[i][j - 1] + 1;
      cost[i][j] = Math.min(sub, del, ins);
    }
  }
  const ops: { op: '=' | 'S' | 'D' | 'I'; r?: string; h?: string }[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const opt = i > 0 && r[i - 1].optional;
    if (
      i > 0 &&
      j > 0 &&
      cost[i][j] ===
        cost[i - 1][j - 1] + (opt || r[i - 1].w === h[j - 1] ? 0 : 1)
    ) {
      ops.push({
        op: opt || r[i - 1].w === h[j - 1] ? '=' : 'S',
        r: r[i - 1].w,
        h: h[j - 1],
      });
      i--;
      j--;
    } else if (i > 0 && cost[i][j] === cost[i - 1][j] + (opt ? 0 : 1)) {
      ops.push({ op: opt ? '=' : 'D', r: r[i - 1].w });
      i--;
    } else {
      ops.push({ op: 'I', h: h[j - 1] });
      j--;
    }
  }
  ops.reverse();
  const res: WerResult = {
    errors: cost[n][m],
    words: r.filter((t) => !t.optional).length,
    sub: 0,
    del: 0,
    ins: 0,
    inventedWords: 0,
    droppedWords: 0,
    diff: [],
  };
  let run = 0;
  let runOp = '';
  const closeRun = () => {
    if (run >= 4 && runOp === 'I') res.inventedWords += run;
    if (run >= 4 && runOp === 'D') res.droppedWords += run;
    run = 0;
  };
  for (const o of ops) {
    if (o.op !== runOp) closeRun();
    runOp = o.op;
    run++;
    if (o.op === 'S') {
      res.sub++;
      res.diff.push(`[${o.r}→${o.h}]`);
    } else if (o.op === 'D') {
      res.del++;
      res.diff.push(`[-${o.r}]`);
    } else if (o.op === 'I') {
      res.ins++;
      res.diff.push(`[+${o.h}]`);
    }
  }
  closeRun();
  return res;
}

/** Character error rate over the normalized text (optional marks dropped, guess kept). */
export function cer(
  ref: string,
  hyp: string
): { errors: number; chars: number } {
  const a = words(refPlain(ref)).join(' ');
  const b = words(hyp).join(' ');
  let prev = Array.from({ length: b.length + 1 }, (_, k) => k);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1);
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
        prev[j] + 1,
        cur[j - 1] + 1
      );
    }
    prev = cur;
  }
  return { errors: prev[b.length], chars: a.length };
}

// ── Cut words ───────────────────────────────────────────────────────────────
// Long-form Whisper drops everything after an accented vowel at the end of a
// word («también» → «tambi», «versión» → «versi», «está» → «est»).

/** Frequent Spanish words with an accent; what is left before the accent is the cut stem. */
const ACCENTED = [
  'también',
  'además',
  'después',
  'aquí',
  'está',
  'están',
  'estás',
  'según',
  'algún',
  'ningún',
  'atrás',
  'detrás',
  'través',
  'demás',
  'inglés',
  'todavía',
  'había',
  'habían',
  'habría',
  'podía',
  'podría',
  'podríamos',
  'tendría',
  'haría',
  'hacía',
  'quería',
  'sabía',
  'categoría',
  'tipografía',
  'tecnología',
  'energía',
  'garantía',
  'compañía',
  'batería',
  'galería',
  'ingeniería',
  'teoría',
  'específico',
  'específica',
  'específicamente',
  'difícil',
  'mostré',
  'envié',
  'hablé',
  'pensé',
  'gustó',
  'quedó',
  'salió',
  'automático',
  'automática',
  'automáticamente',
  'teléfono',
];

/** Real words (Spanish or English) that must never count as cut. */
const NOT_CUT = new Set([
  'si',
  'casi',
  'taxi',
  'pepsi',
  'sexi',
  'quasi',
  'ci',
  'sci',
  'esta',
  'estas',
  'ten',
  'ser',
  'per',
  'pas',
  'cat',
  'art',
  'inter',
  'jam',
  'com',
  'quiz',
  'all',
  'estar',
  'mayor',
  'auditor',
  'anal',
  'dec',
  'ven',
  'deber',
  'gustar',
  'exist',
  'funcion',
  'blog',
  'log',
  'catalog',
  'dialog',
  'analog',
  'economy',
]);

const STEMS: Map<string, string> = (() => {
  const m = new Map<string, string>();
  for (const w of ACCENTED) {
    const at = w.search(/[áéíóú]/);
    const stem = w.slice(0, at);
    if (stem.length >= 3 && !NOT_CUT.has(stem) && !m.has(stem)) m.set(stem, w);
  }
  return m;
})();

/** «-ción», «-sión», «-xión» cut to «-ci», «-si», «-xi»; «-grafía», «-logía»… cut to the bare root. */
const CUT_ENDING = /^[a-zñ]{2,}(?:[cs]i|cci|xi|graf|olog|onom)$/;

export interface CutWord {
  word: string;
  index: number;
  guess?: string;
}

/**
 * Words that look truncated at an accented vowel. The last word of the text is
 * skipped only when `allowOpenEnd` is set (a recording stopped mid-word).
 */
export function cutWords(
  text: string,
  opts: { allowOpenEnd?: boolean } = {}
): CutWord[] {
  const ws = words(text);
  const out: CutWord[] = [];
  ws.forEach((w, index) => {
    if (opts.allowOpenEnd && index === ws.length - 1) return;
    if (NOT_CUT.has(w) || /\d/.test(w)) return;
    const guess = STEMS.get(w);
    if (guess) out.push({ word: w, index, guess });
    else if (CUT_ENDING.test(w) && !/[áéíóú]/.test(w))
      out.push({ word: w, index });
  });
  return out;
}

// ── Names ───────────────────────────────────────────────────────────────────

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Count each term in the text, case-insensitive, whole words, longest term
 * first so «Claude Code» is not also counted as «Claude».
 */
export function countTerms(text: string, terms: string[]): Map<string, number> {
  let rest = ` ${text.toLowerCase()} `;
  const out = new Map<string, number>();
  for (const term of [...new Set(terms)].sort((a, b) => b.length - a.length)) {
    const re = new RegExp(
      `(?<![\\p{L}\\p{N}])${escapeRe(term.toLowerCase())}(?![\\p{L}\\p{N}])`,
      'gu'
    );
    let n = 0;
    rest = rest.replace(re, () => {
      n++;
      return ' \u0000 ';
    });
    out.set(term, n);
  }
  return out;
}

export interface NameResult {
  /** Times a term occurs in the reference (it was said). */
  said: number;
  /** Of those, how many the hypothesis wrote with the right spelling. */
  right: number;
  /** The same two counts for vocabulary terms alone (the acceptance criterion). */
  vocabSaid: number;
  vocabRight: number;
  /** Vocabulary terms written more often than they were said: invented names. */
  unsaid: number;
  missed: string[];
  unsaidTerms: string[];
}

/**
 * `vocabulary` terms are checked both ways (said → written, and written but
 * never said). `extra` are other names in this note (people, clients): only
 * said → written.
 */
export function nameCheck(
  ref: string,
  hyp: string,
  vocabulary: string[],
  extra: string[] = []
): NameResult {
  const all = [...new Set([...vocabulary, ...extra])];
  const r = countTerms(refPlain(ref), all);
  const h = countTerms(hyp, all);
  const vocab = new Set(vocabulary);
  const res: NameResult = {
    said: 0,
    right: 0,
    vocabSaid: 0,
    vocabRight: 0,
    unsaid: 0,
    missed: [],
    unsaidTerms: [],
  };
  for (const term of all) {
    const rc = r.get(term) ?? 0;
    const hc = h.get(term) ?? 0;
    res.said += rc;
    res.right += Math.min(rc, hc);
    if (vocab.has(term)) {
      res.vocabSaid += rc;
      res.vocabRight += Math.min(rc, hc);
    }
    if (hc < rc) res.missed.push(`${term} ×${rc - hc}`);
    if (vocab.has(term) && hc > rc) {
      res.unsaid += hc - rc;
      res.unsaidTerms.push(`${term} ×${hc - rc}`);
    }
  }
  return res;
}

export function parseList(fileText: string): string[] {
  return fileText
    .split('\n')
    .map((l) => l.replace(/#.*/, '').trim())
    .filter(Boolean);
}
