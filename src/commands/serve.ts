import { spawn } from 'node:child_process';
import http from 'node:http';
import { Readable } from 'node:stream';
import pc from 'picocolors';
import {
  COHERE_MODELS,
  CohereEngine,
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
          new Error(`ffmpeg could not decode the audio: ${err.slice(0, 200)}`)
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
 * No auth: bind it to localhost or a private network.
 */
export async function runServe(opts: ServeOptions): Promise<void> {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 8771;
  const maxQueue = opts.maxQueue ?? 16;
  const devices = opts.device
    ? (opts.device.split(',') as Device[])
    : undefined;
  const engine = new CohereEngine({
    ...enginePaths(),
    model: opts.model,
    devices,
    dtype: opts.dtype as Dtype | undefined,
  });
  process.stderr.write(pc.dim(`Loading ${engine.model}…\n`));
  await engine.load();
  process.stderr.write(
    `${pc.green('Ready')} on ${engine.device}/${engine.dtype} in ${(engine.loadMs / 1000).toFixed(1)} s · http://${host}:${port}/v1\n`
  );

  let served = 0;
  let audioSec = 0;
  let busyMs = 0;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        return json(res, 200, {
          status: 'ok',
          model: engine.model,
          device: engine.device,
          dtype: engine.dtype,
          queued: engine.queued,
          served,
          rtfx: busyMs ? +(audioSec / (busyMs / 1000)).toFixed(1) : null,
        });
      }
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        return json(res, 200, {
          object: 'list',
          data: [{ id: engine.model, object: 'model', owned_by: 'cohere' }],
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
      const form = await new Request('http://local', {
        method: 'POST',
        headers: req.headers as Record<string, string>,
        body: Readable.toWeb(req) as ReadableStream,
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

      const r = await engine.transcribe({
        audio,
        language,
        mode: mode === 'clean' ? 'clean' : 'verbatim',
        words,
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
      return json(res, 500, { error: { message: String(err).slice(0, 300) } });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const stop = async () => {
    server.close();
    await engine.dispose();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await new Promise(() => undefined);
}
