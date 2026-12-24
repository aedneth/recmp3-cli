import { EventEmitter } from 'node:events';
import { log } from '../log.js';
import { echoesPrompt, isHallucination } from './cleanup.js';
import type { Utterance } from './segmenter.js';
import { buildWhisperPrompt, languageCode } from './vocabulary.js';
import { encodeWav } from './wav.js';

/** Any OpenAI-compatible /audio/transcriptions endpoint (Groq, OpenAI, a self-hosted server). */
export interface Endpoint {
  name: string;
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  /** Cohere Transcribe takes no prompt and handles long audio itself. */
  kind?: 'whisper' | 'cohere';
  /** Cohere transcript_mode. */
  mode?: 'clean' | 'verbatim';
  /** Did not answer the start-up probe: tried last until it answers. */
  down?: boolean;
}

export function endpointKind(model: string): 'whisper' | 'cohere' {
  return /cohere|transcribe-2|\bnano\b/i.test(model) ? 'cohere' : 'whisper';
}

/** One quick GET /v1/models: is the server up, and which engine does it run? */
export async function probeServer(
  baseUrl: string,
  apiKey?: string,
  timeoutMs = 1500
): Promise<{ ok: boolean; kind?: 'whisper' | 'cohere'; device?: string }> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/models`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: res.status !== 401 && res.status < 500 };
    const body = (await res.json()) as {
      data?: Array<{ id?: string; owned_by?: string; device?: string }>;
    };
    const ids = (body.data ?? []).map((m) => `${m.id} ${m.owned_by}`).join(' ');
    return {
      ok: true,
      kind: ids ? endpointKind(ids) : undefined,
      device: body.data?.[0]?.device,
    };
  } catch {
    return { ok: false };
  }
}

export interface SegmentResult {
  index: number;
  startSec: number;
  endSec: number;
  text: string;
  endpoint?: string;
  latencyMs?: number;
  dropped?: string; // why the text was discarded
}

export interface LiveTranscriberOptions {
  endpoints: Endpoint[];
  language?: string; // undefined = detect on the first solid utterance, then lock
  vocabulary: string[];
  concurrency?: number;
}

interface WhisperSeg {
  text: string;
  no_speech_prob?: number;
  avg_logprob?: number;
  compression_ratio?: number;
}

export class RateLimitError extends Error {
  constructor(readonly retryAfterMs: number) {
    super('rate limited');
  }
}

/**
 * Transcribes utterances as they arrive, a few in parallel, and keeps the
 * transcript in speaking order. Emits `update` whenever text changes.
 */
export class LiveTranscriber extends EventEmitter {
  private queue: Utterance[] = [];
  private inFlight = 0;
  private results = new Map<number, SegmentResult>();
  private expected = 0;
  private idleWaiters: Array<() => void> = [];
  private partialBusy = false;
  private partialPausedUntil = 0;
  private partialText = '';
  /** Utterance the shown preview belongs to; it stays until that final lands. */
  private partialFor = -1;
  /** Latest preview: reused as the final when the phrase closes with no new speech. */
  private lastPreview?: { tag: string; text: Promise<string | undefined> };
  /** Finals taken from a preview instead of a new request. */
  reused = 0;
  language?: string;
  readonly concurrency: number;
  lastError?: string;
  totalLatencyMs = 0;

  constructor(private opts: LiveTranscriberOptions) {
    super();
    // A server that did not answer the probe starts parked for 30 s.
    for (const e of opts.endpoints)
      if (e.down && opts.endpoints.length > 1)
        this.cooling.set(endpointKey(e), Date.now() + 30_000);
    this.language = opts.language;
    this.concurrency = opts.concurrency ?? 3;
  }

  get pending(): number {
    return this.queue.length + this.inFlight;
  }

  get segmentCount(): number {
    return this.expected;
  }

  add(u: Utterance): void {
    this.expected++;
    const p = this.lastPreview;
    if (
      u.tag &&
      p?.tag === u.tag &&
      this.opts.endpoints[0]?.kind === 'cohere'
    ) {
      // The preview already heard all of this phrase's speech: its text is the
      // final, so the phrase lands as soon as the pause is detected.
      this.lastPreview = undefined;
      this.inFlight++;
      p.text
        .then((text) => {
          if (text === undefined) {
            if (this.partialText) this.partialFor = u.index;
            return void this.queue.unshift(u);
          }
          this.reused++;
          this.results.set(u.index, {
            index: u.index,
            startSec: u.startSec,
            endSec: u.endSec ?? u.startSec + u.samples.length / 16000,
            text,
            endpoint: this.opts.endpoints[0].name,
            latencyMs: 0,
          });
          if (this.partialFor === u.index || this.partialFor === -1) {
            this.partialText = '';
            this.partialFor = -1;
          }
        })
        .finally(() => {
          this.inFlight--;
          this.emit('update');
          this.pump();
          if (this.pending === 0) {
            for (const w of this.idleWaiters.splice(0)) w();
          }
        });
      return;
    }
    this.queue.push(u);
    // The preview stays on screen until this utterance's final replaces it,
    // so the gray text does not blink out for the 0.3 s in between.
    if (this.partialText) this.partialFor = u.index;
    this.pump();
    this.emit('update');
  }

  /** Ordered transcript of finished utterances. Stops at the first gap. */
  committedText(): string {
    const parts: string[] = [];
    for (const r of [...this.results.values()].sort(
      (a, b) => a.index - b.index
    )) {
      if (r.text) parts.push(r.text);
    }
    return joinText(parts);
  }

  /** Preview of the utterance still being spoken (best effort, may be empty). */
  get partial(): string {
    return this.partialText;
  }

  segments(): SegmentResult[] {
    return [...this.results.values()].sort((a, b) => a.index - b.index);
  }

  /**
   * Best-effort preview of the open utterance: at most one request in flight,
   * backs off entirely for a while after any rate limit.
   */
  previewOpen(samples: Int16Array, tag?: string): boolean {
    if (this.partialBusy || Date.now() < this.partialPausedUntil) return false;
    if (this.queue.length > 0 || this.inFlight >= this.concurrency)
      return false;
    const ep = this.opts.endpoints[0];
    // Previews only on your own server: cloud quotas are tight.
    if (ep.name !== 'server' || this.isParked(ep)) return false;
    this.partialBusy = true;
    const forUtterance = this.expected;
    const req = this.request(ep, samples, this.committedText());
    if (tag)
      this.lastPreview = {
        tag,
        text: req.then(
          (r) => r.text,
          () => undefined
        ),
      };
    req
      .then((r) => {
        // The utterance closed meanwhile: its final text is on the way.
        if (this.expected === forUtterance && this.queue.length === 0) {
          this.partialText = r.text;
          this.partialFor = -1;
          this.emit('update');
        }
      })
      .catch((err) => {
        if (err instanceof RateLimitError)
          this.partialPausedUntil = Date.now() + 120_000;
      })
      .finally(() => {
        this.partialBusy = false;
      });
    return true;
  }

  /** Resolves when every queued utterance has a result. */
  drain(): Promise<void> {
    if (this.pending === 0) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  private pump(): void {
    while (this.inFlight < this.concurrency && this.queue.length) {
      const u = this.queue.shift();
      if (!u) break;
      this.inFlight++;
      this.transcribe(u)
        .then((r) => {
          this.results.set(u.index, r);
          if (this.partialFor === u.index) {
            this.partialText = '';
            this.partialFor = -1;
          }
        })
        .finally(() => {
          this.inFlight--;
          this.emit('update');
          this.pump();
          if (this.pending === 0) {
            for (const w of this.idleWaiters.splice(0)) w();
          }
        });
    }
  }

  private async transcribe(u: Utterance): Promise<SegmentResult> {
    const base = {
      index: u.index,
      startSec: u.startSec,
      endSec: u.endSec ?? u.startSec + u.samples.length / 16000,
    };
    // Previous text: everything already transcribed before this utterance.
    const previous = joinText(
      this.segments()
        .filter((r) => r.index < u.index)
        .map((r) => r.text)
    );

    let lastErr: unknown;
    let shortWaits = 0;
    for (let attempt = 0; attempt < 6; attempt++) {
      const ep = this.pickEndpoint(attempt);
      if (!ep) {
        // Every endpoint is out of quota or resting after failures: fail fast.
        const quota = [...this.exhausted.values()].some((t) => t >= Date.now());
        lastErr = quota
          ? new Error(this.quotaMessage())
          : (lastErr ?? new Error('no endpoint answered'));
        break;
      }
      try {
        const t0 = Date.now();
        const r = await this.request(ep, u.samples, previous);
        const latencyMs = Date.now() - t0;
        this.totalLatencyMs += latencyMs;
        if (!this.language && u.speechSec >= 3 && r.language)
          this.language = r.language;
        // Cohere does not invent subtitle credits on noise (24-12), and these
        // filters delete a real short «Gracias»: Whisper only.
        const dropped =
          ep.kind === 'cohere'
            ? undefined
            : isHallucination(r.text, u)
              ? 'hallucination'
              : echoesPrompt(r.text, r.prompt)
                ? 'prompt echo'
                : undefined;
        return {
          ...base,
          text: dropped ? '' : r.text,
          endpoint: ep.name,
          latencyMs,
          dropped,
        };
      } catch (err) {
        lastErr = err;
        log.debug(
          `segment ${u.index} attempt ${attempt + 1} on ${ep.name} failed: ${String(err)}`
        );
        if (err instanceof RateLimitError) {
          if (err.retryAfterMs > 60_000) {
            // Daily/hourly quota: park this endpoint and move on at once.
            this.exhausted.set(endpointKey(ep), Date.now() + err.retryAfterMs);
            attempt--;
            continue;
          }
          // Per-minute limit: wait it out on the same endpoint.
          await sleep(err.retryAfterMs);
          if (shortWaits++ < 10) attempt--;
          continue;
        }
        // A server that fails or times out is parked for 30 s so the next
        // phrases go straight to the fallback instead of waiting on it again.
        // Only your own server rests: a cloud hiccup keeps the usual backoff.
        if (ep.name === 'server' && this.opts.endpoints.length > 1)
          this.cooling.set(endpointKey(ep), Date.now() + 30_000);
        else await sleep(Math.min(500 * 2 ** attempt, 8000));
      }
    }
    this.lastError =
      lastErr instanceof Error ? lastErr.message : String(lastErr);
    this.emit('error', this.lastError);
    this.failed.set(u.index, u);
    return { ...base, text: '', dropped: `error: ${this.lastError}` };
  }

  /** Endpoints parked until a time because their quota ran out. */
  private exhausted = new Map<string, number>();
  /** Endpoints resting 30 s after a failure (not a quota). */
  private cooling = new Map<string, number>();
  /** Utterances every attempt failed on, kept for one last try at the end. */
  private failed = new Map<number, Utterance>();

  /**
   * One more pass over phrases that failed (a server restart, a network blip),
   * with every endpoint allowed again. Without it they are holes in the text.
   */
  async retryFailed(): Promise<number> {
    if (!this.failed.size) return 0;
    this.cooling.clear();
    const again = [...this.failed.values()];
    this.failed.clear();
    for (const u of again) {
      this.results.delete(u.index);
      this.queue.push(u);
    }
    this.pump();
    await this.drain();
    if (!this.failed.size) this.lastError = undefined;
    return again.length - this.failed.size;
  }

  private isParked(e: Endpoint): boolean {
    const k = endpointKey(e);
    return (
      Math.max(this.exhausted.get(k) ?? 0, this.cooling.get(k) ?? 0) >=
      Date.now()
    );
  }

  private pickEndpoint(attempt: number): Endpoint | undefined {
    const live = this.opts.endpoints.filter((e) => !this.isParked(e));
    // A server down at start-up goes last until it answers once.
    live.sort((a, b) => Number(!!a.down) - Number(!!b.down));
    return live.length ? live[attempt % live.length] : undefined;
  }

  quotaMessage(): string {
    const until = Math.min(
      ...this.exhausted.values(),
      ...this.cooling.values()
    );
    const min = Math.max(1, Math.round((until - Date.now()) / 60_000));
    return `Transcription quota used up on every endpoint (next one frees in about ${min} min). Audio is saved; run "recmp3 transcribe last" later, or set up the self-hosted server.`;
  }

  private async request(
    ep: Endpoint,
    samples: Int16Array,
    previous: string
  ): Promise<{ text: string; language?: string; prompt: string }> {
    const form = new FormData();
    // 250 ms of silence on each side: Whisper clips words that touch the edges.
    const wav = encodeWav(samples, 250);
    form.append(
      'file',
      new Blob([wav], { type: 'audio/wav' }),
      'utterance.wav'
    );
    form.append('model', ep.model);
    form.append('response_format', 'verbose_json');
    form.append('temperature', '0');
    if (this.language) form.append('language', this.language);
    // Short phrases get no previous text: large-v3 "finishes" them by copying it.
    const context = samples.length < 16000 * 4 ? '' : previous;
    const prompt =
      ep.kind === 'cohere'
        ? ''
        : buildWhisperPrompt({
            language: this.language,
            vocabulary: this.opts.vocabulary,
            previous: context,
          });
    if (prompt) form.append('prompt', prompt);
    if (ep.kind === 'cohere')
      form.append('transcript_mode', ep.mode ?? 'clean');

    const res = await fetch(
      `${ep.baseUrl.replace(/\/$/, '')}/audio/transcriptions`,
      {
        method: 'POST',
        headers: ep.apiKey ? { Authorization: `Bearer ${ep.apiKey}` } : {},
        body: form,
        // Long pieces (whole-file mode) get 0.2 s more per second of audio.
        signal: AbortSignal.timeout(
          Math.round(
            (ep.timeoutMs ?? 30_000) +
              (samples.length / 16000) * (ep.kind === 'cohere' ? 300 : 200)
          )
        ),
      }
    );
    if (res.status === 429) {
      const ra = Number(res.headers.get('retry-after'));
      throw new RateLimitError(
        Number.isFinite(ra) && ra > 0 ? ra * 1000 : 5000
      );
    }
    if (!res.ok) {
      throw new Error(
        `${ep.name} HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`
      );
    }
    const raw = (await res.json()) as {
      text?: string;
      language?: string;
      segments?: WhisperSeg[];
    };
    let text = raw.text ?? '';
    if (raw.segments?.length) {
      // Drop Whisper segments it itself flags as non-speech or degenerate.
      text = raw.segments
        .filter(
          (s) =>
            // Eval 17-12: invented name lists on noise came back with logprob
            // around -2.3 and no_speech_prob below 0.6, so low confidence alone drops.
            (s.avg_logprob ?? 0) >= -1.0 &&
            !((s.no_speech_prob ?? 0) > 0.6 && (s.avg_logprob ?? 0) < -0.5) &&
            (s.compression_ratio ?? 0) < 2.4
        )
        .map((s) => s.text)
        .join('');
    }
    if (ep.down) ep.down = false;
    return { text: text.trim(), language: languageCode(raw.language), prompt };
  }
}

function endpointKey(e: Endpoint): string {
  return `${e.name}:${e.model}`;
}

export function joinText(parts: string[]): string {
  return parts
    .map((p) => p.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+([,.;:!?])/g, '$1');
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
