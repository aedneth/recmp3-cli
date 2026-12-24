import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { Readable } from 'node:stream';
import pc from 'picocolors';
import {
  COHERE_MODELS,
  CohereEngine,
  DEVICES,
  type Device,
  type Dtype,
  type TranscriptMode,
  decodePcmWav,
} from '../engine/cohere.js';
import { enginePaths } from '../engine/install.js';
import { log } from '../log.js';

export interface ServeOptions {
  host?: string;
  port?: number;
  model?: string;
  device?: string;
  dtype?: string;
  maxQueue?: number;
  /** File holding a bearer token every request but /health must carry. */
  tokenFile?: string;
  /** Largest upload in MB (default 200). */
  maxMb?: number;
  /** Longest audio in seconds (default 3 h). */
  maxSec?: number;
  /** Quit after this many minutes without a request (0 = never). */
  idleExit?: number;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

/** The request body, cut off with 413 past `limit` bytes. */
function limitedBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  limit: number
): ReadableStream {
  let seen = 0;
  const counted = req.on('data', (d: Buffer) => {
    seen += d.length;
    if (seen > limit && !res.headersSent) {
      // Answer 413 before dropping the socket, so the client sees why.
      json(
        res,
        413,
        { error: { message: `upload over ${limit / 1e6} MB` } },
        { connection: 'close' }
      );
      req.destroy();
    }
  });
  return Readable.toWeb(counted) as ReadableStream;
}

/** Model ids a client may send; anything else is served by the loaded model. */
const ALIASES = new Set([
  'cohere-transcribe-2.0-nano',
  'nano',
  'whisper-1',
  COHERE_MODELS.nano,
]);

/** Any audio ffmpeg can read, to 16 kHz mono float samples. */
function decodeWithFfmpeg(buf: Buffer): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', [
      '-v',
      'error',
      // Untrusted input: no file, network or playlist protocol may be opened.
      '-protocol_whitelist',
      'pipe',
      '-i',
      'pipe:0',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-f',
      'f32le',
      'pipe:1',
    ]);
    const out: Buffer[] = [];
    let err = '';
    ff.stdout.on('data', (d: Buffer) => out.push(d));
    ff.stderr.on('data', (d: Buffer) => {
      err += d.toString();
    });
    ff.on('error', reject);
    ff.on('close', (code) => {
      if (code !== 0)
        return reject(
          new HttpError(
            400,
            `ffmpeg could not decode the audio: ${err.slice(0, 200)}`
          )
        );
      const b = Buffer.concat(out);
      resolve(
        new Float32Array(
          b.buffer,
          b.byteOffset,
          Math.floor(b.length / 4)
        ).slice()
      );
    });
    ff.stdin.on('error', () => undefined);
    ff.stdin.end(buf);
  });
}

function json(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

/**
 * OpenAI-compatible transcription server backed by the local Cohere engine.
 * `POST /v1/audio/transcriptions`, `GET /v1/models`, `GET /health`.
 * Without --token-file there is no auth: bind it to localhost or a private network.
 */
export async function runServe(opts: ServeOptions): Promise<void> {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 8771;
  const maxQueue = opts.maxQueue ?? 16;
  const maxBytes = (opts.maxMb ?? 200) * 1e6;
  const maxSec = opts.maxSec ?? 3 * 3600;
  const devices = opts.device
    ? (opts.device.split(',') as Device[])
    : undefined;
  for (const d of devices ?? []) {
    if (!DEVICES.includes(d))
      throw new Error(`Unknown device "${d}". Use ${DEVICES.join(', ')}.`);
  }
  const token = opts.tokenFile
    ? Buffer.from(readFileSync(opts.tokenFile, 'utf8').trim())
    : undefined;
  if (opts.tokenFile && !token?.length)
    throw new Error(`${opts.tokenFile} is empty.`);
  const authorized = (req: http.IncomingMessage) => {
    if (!token) return true;
    const got = Buffer.from(
      String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
    );
    return got.length === token.length && timingSafeEqual(got, token);
  };
  const engine = new CohereEngine({
    ...enginePaths(),
    model: opts.model,
    devices,
    dtype: opts.dtype as Dtype | undefined,
  });
  let ready = false;

  let lastRequestAt = Date.now();
  if (opts.idleExit && opts.idleExit > 0) {
    const idleMs = opts.idleExit * 60_000;
    setInterval(() => {
      if (engine.busy === 0 && Date.now() - lastRequestAt > idleMs) {
        process.stderr.write(`Idle for ${opts.idleExit} min: stopping.\n`);
        void stop();
      }
    }, 30_000).unref();
  }
  let served = 0;
  let audioSec = 0;
  let busyMs = 0;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (url.pathname !== '/health') lastRequestAt = Date.now();
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        return json(res, 200, {
          status: ready ? 'ok' : 'loading',
          model: engine.model,
          device: engine.device,
          dtype: engine.dtype,
          queued: engine.queued,
          served,
          rtfx: busyMs ? +(audioSec / (busyMs / 1000)).toFixed(1) : null,
        });
      }
      if (!authorized(req))
        return json(res, 401, { error: { message: 'missing or wrong token' } });
      if (!ready)
        return json(
          res,
          503,
          { error: { message: 'loading the model' } },
          { 'retry-after': '1' }
        );
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        return json(res, 200, {
          object: 'list',
          data: [
            {
              id: engine.model,
              object: 'model',
              owned_by: 'cohere',
              // Clients size their timeouts by it: the CPU is 5x slower.
              device: engine.device,
            },
          ],
        });
      }
      if (
        req.method !== 'POST' ||
        url.pathname !== '/v1/audio/transcriptions'
      ) {
        return json(res, 404, { error: { message: 'not found' } });
      }
      if (engine.queued >= maxQueue) {
        return json(
          res,
          503,
          { error: { message: 'busy' } },
          { 'retry-after': '2' }
        );
      }
      if (Number(req.headers['content-length'] ?? 0) > maxBytes)
        throw new HttpError(413, `upload over ${maxBytes / 1e6} MB`);
      const hungUp = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) hungUp.abort();
      });
      const form = await new Request('http://local', {
        method: 'POST',
        headers: req.headers as Record<string, string>,
        body: limitedBody(req, res, maxBytes),
        duplex: 'half',
      } as RequestInit).formData();
      const file = form.get('file');
      if (!(file instanceof Blob))
        return json(res, 400, { error: { message: 'file is required' } });
      const model = String(form.get('model') ?? '');
      if (model && !ALIASES.has(model) && model !== engine.model) {
        log.debug(`serve: request for ${model} served by ${engine.model}`);
      }
      const format = String(form.get('response_format') ?? 'json');
      if (!['json', 'text', 'verbose_json'].includes(format)) {
        return json(res, 400, {
          error: { message: `unsupported response_format ${format}` },
        });
      }
      const mode = String(
        form.get('transcript_mode') ?? 'verbatim'
      ) as TranscriptMode;
      if (mode !== 'clean' && mode !== 'verbatim')
        throw new HttpError(400, 'transcript_mode must be clean or verbatim');
      const language =
        String(form.get('language') ?? '').toLowerCase() || undefined;
      const words = form
        .getAll('timestamp_granularities[]')
        .map(String)
        .includes('word');

      const buf = Buffer.from(await file.arrayBuffer());
      if (!buf.length)
        return json(res, 400, { error: { message: 'empty file' } });
      const audio = decodePcmWav(buf) ?? (await decodeWithFfmpeg(buf));
      if (audio.length / 16000 > maxSec)
        throw new HttpError(413, `audio over ${maxSec} s`);

      const r = await engine.transcribe({
        audio,
        language,
        mode,
        words,
        signal: hungUp.signal,
      });
      served++;
      audioSec += r.durationSec;
      busyMs += r.ms;
      log.debug(`serve: ${r.durationSec.toFixed(1)} s in ${r.ms} ms`);

      if (format === 'text') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end(r.text);
      }
      if (format === 'json') return json(res, 200, { text: r.text });
      return json(res, 200, {
        task: 'transcribe',
        language: r.language ?? language ?? null,
        duration: r.durationSec,
        text: r.text,
        // One segment for the whole input: Cohere has no per-segment confidence,
        // so clients that filter Whisper segments by logprob keep everything.
        segments: [{ id: 0, start: 0, end: r.durationSec, text: r.text }],
        ...(r.words
          ? {
              words: r.words.map((w) => ({
                word: w.word,
                start: w.startSec,
                end: w.endSec,
              })),
            }
          : {}),
      });
    } catch (err) {
      log.debug(`serve: ${String(err)}`);
      if (res.headersSent || res.destroyed) return;
      const status = err instanceof HttpError ? err.status : 500;
      return json(res, status, {
        error: {
          message: (err instanceof Error ? err.message : String(err)).slice(
            0,
            300
          ),
        },
      });
    }
  });

  // The port is taken before the model loads: a second `serve` (two commands
  // auto-starting at once) fails here instead of loading the model twice.
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  process.stderr.write(pc.dim(`Loading ${engine.model}…\n`));
  await engine.load();
  ready = true;
  process.stderr.write(
    `${pc.green('Ready')} on ${engine.device}/${engine.dtype} in ${(engine.loadMs / 1000).toFixed(1)} s · http://${host}:${port}/v1\n`
  );
  async function stop() {
    // Finish the requests in flight (at most 10 s), then free the GPU.
    await Promise.race([
      new Promise((r) => server.close(r)),
      new Promise((r) => setTimeout(r, 10_000)),
    ]);
    await engine.dispose();
    process.exit(0);
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await new Promise(() => undefined);
}
