import type { SegmentResult } from './engine.js';
import { joinText } from './engine.js';

/**
 * The transcript the user edits while recording.
 *
 * Until the first edit there is no buffer: the text is the transcriber's own.
 * From the first edit on, `doc` holds the user's version of every phrase up to
 * `next` (exclusive). Phrases finish out of order (several are transcribed at
 * once), so a phrase joins `doc` only when every phrase before it has
 * finished; the rest is shown after it as a read-only tail. New text is always
 * appended at the end, so the cursor never jumps while the user types.
 */
export class EditBuffer {
  private doc: string | null = null;
  private next = 0;
  private pos = 0;

  get active(): boolean {
    return this.doc !== null;
  }

  get cursor(): number {
    return this.pos;
  }

  /** The editable text (empty before the first edit). */
  get value(): string {
    return this.doc ?? '';
  }

  /** Start (or resume) editing, with the cursor at the end. */
  begin(segments: SegmentResult[]): void {
    if (this.doc === null) {
      this.doc = '';
      this.next = 0;
    }
    this.absorb(segments);
    this.pos = this.doc.length;
  }

  /** Append the phrases that finished in order since the last call. */
  absorb(segments: SegmentResult[]): boolean {
    if (this.doc === null) return false;
    const byIndex = new Map(segments.map((s) => [s.index, s]));
    let changed = false;
    while (byIndex.has(this.next)) {
      const t = (byIndex.get(this.next)?.text ?? '').trim();
      if (t) {
        const glue =
          this.doc === '' || /\s$/.test(this.doc) || /^[,.;:!?]/.test(t)
            ? ''
            : ' ';
        this.doc += glue + t;
        changed = true;
      }
      this.next++;
    }
    return changed;
  }

  /** Finished phrases that cannot join yet because an earlier one is still pending. */
  tail(segments: SegmentResult[]): string {
    if (this.doc === null) return '';
    return joinText(
      segments.filter((s) => s.index >= this.next).map((s) => s.text)
    );
  }

  /** Full text: the edited part, then whatever has not joined it yet. */
  text(segments: SegmentResult[]): string {
    if (this.doc === null) return joinText(segments.map((s) => s.text));
    this.absorb(segments);
    return joinText([this.doc, this.tail(segments)]);
  }

  insert(s: string): void {
    if (this.doc === null || !s) return;
    const clean = s.replace(/[\r\n\t]+/g, ' ');
    this.doc = this.doc.slice(0, this.pos) + clean + this.doc.slice(this.pos);
    this.pos += clean.length;
  }

  backspace(): void {
    if (this.doc === null || this.pos === 0) return;
    this.doc = this.doc.slice(0, this.pos - 1) + this.doc.slice(this.pos);
    this.pos--;
  }

  /** Delete the word before the cursor (Ctrl+W / Ctrl+Backspace). */
  backspaceWord(): void {
    if (this.doc === null || this.pos === 0) return;
    const start = wordStart(this.doc, this.pos);
    this.doc = this.doc.slice(0, start) + this.doc.slice(this.pos);
    this.pos = start;
  }

  del(): void {
    if (this.doc === null || this.pos >= this.doc.length) return;
    this.doc = this.doc.slice(0, this.pos) + this.doc.slice(this.pos + 1);
  }

  left(): void {
    this.pos = Math.max(0, this.pos - 1);
  }

  right(): void {
    this.pos = Math.min(this.value.length, this.pos + 1);
  }

  wordLeft(): void {
    this.pos = wordStart(this.value, this.pos);
  }

  wordRight(): void {
    const d = this.value;
    let i = this.pos;
    while (i < d.length && /\s/.test(d[i])) i++;
    while (i < d.length && !/\s/.test(d[i])) i++;
    this.pos = i;
  }

  home(): void {
    this.pos = 0;
  }

  end(): void {
    this.pos = this.value.length;
  }

  /** Move the cursor to an absolute offset (used for up/down between wrapped lines). */
  moveTo(offset: number): void {
    this.pos = Math.max(0, Math.min(this.value.length, offset));
  }
}

function wordStart(d: string, pos: number): number {
  let i = pos;
  while (i > 0 && /\s/.test(d[i - 1])) i--;
  while (i > 0 && !/\s/.test(d[i - 1])) i--;
  return i;
}

/** A wrapped line and where it starts in the text. */
export interface WrappedLine {
  start: number;
  text: string;
}

/** Wrap at spaces to `width`, keeping each line's offset so a cursor can be placed. */
export function wrapWithOffsets(text: string, width: number): WrappedLine[] {
  const lines: WrappedLine[] = [];
  let start = 0;
  while (start < text.length) {
    if (text.length - start <= width) {
      lines.push({ start, text: text.slice(start) });
      return lines;
    }
    let cut = text.lastIndexOf(' ', start + width);
    const forced = cut <= start; // one very long word
    if (forced) cut = start + width;
    lines.push({ start, text: text.slice(start, cut) });
    start = forced ? cut : cut + 1;
  }
  if (lines.length === 0 || text.endsWith(' '))
    lines.push({ start: text.length, text: '' });
  return lines;
}

/** Which wrapped line holds the cursor. */
export function lineOf(lines: WrappedLine[], offset: number): number {
  for (let i = lines.length - 1; i >= 0; i--)
    if (offset >= lines[i].start) return i;
  return 0;
}

/**
 * Word-for-word replacements the user made (heard -> meant), from an LCS of
 * the raw and edited transcripts. Only 1-to-1 swaps between matching words are
 * returned; deletions and rewrites of whole passages are not corrections of a
 * term. Long texts (over `maxWords`) are skipped to keep it cheap.
 */
export function wordCorrections(
  raw: string,
  edited: string,
  maxWords = 2500
): Array<{ heard: string; meant: string }> {
  const a = tokens(raw);
  const b = tokens(edited);
  if (!a.length || !b.length || a.length > maxWords || b.length > maxWords)
    return [];
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] =
        norm(a[i]) === norm(b[j])
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: Array<{ heard: string; meant: string }> = [];
  let i = 0;
  let j = 0;
  const delA: string[] = [];
  const insB: string[] = [];
  const flushPair = () => {
    if (delA.length === 1 && insB.length === 1)
      out.push({ heard: strip(delA[0]), meant: strip(insB[0]) });
    delA.length = 0;
    insB.length = 0;
  };
  while (i < n || j < m) {
    if (i < n && j < m && norm(a[i]) === norm(b[j])) {
      flushPair();
      i++;
      j++;
    } else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) {
      insB.push(b[j++]);
    } else {
      delA.push(a[i++]);
    }
  }
  flushPair();
  return out.filter(
    (p) => p.heard && p.meant && norm(p.heard) !== norm(p.meant)
  );
}

function tokens(s: string): string[] {
  return s.split(/\s+/).filter(Boolean);
}

function strip(w: string): string {
  return w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

function norm(w: string): string {
  return strip(w).toLowerCase();
}
