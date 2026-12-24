import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  COHERE_LANGUAGES,
  collapseLoops,
  decodePcmWav,
  defaultDtype,
} from '../../src/engine/cohere.js';
import { LiveTranscriber, endpointKind } from '../../src/live/engine.js';
import { splitAtQuiet } from '../../src/live/session.js';
import { segmenterOptions } from '../../src/live/setup.js';
import { encodeWav } from '../../src/live/wav.js';

describe('decodePcmWav', () => {
  it('decodes 16 kHz mono s16 and averages stereo', () => {
    const mono = encodeWav(new Int16Array([0, 16384, -16384, 32767]));
    expect(Array.from(decodePcmWav(mono) ?? [])).toEqual([
      0,
      0.5,
      -0.5,
      32767 / 32768,
    ]);
  });
  it('refuses anything that is not 16 kHz 16-bit PCM', () => {
    const wav = encodeWav(new Int16Array(10));
    wav.writeUInt32LE(44100, 24); // sample rate field
    expect(decodePcmWav(wav)).toBeUndefined();
    expect(
      decodePcmWav(
        Buffer.from('ID3 not a wav at all, just bytes......................')
      )
    ).toBeUndefined();
  });
  it('reads to the end when a streaming writer left the data size at 0', () => {
    const wav = encodeWav(new Int16Array([1, 2, 3]));
    wav.writeUInt32LE(0, 40);
    expect(decodePcmWav(wav)?.length).toBe(3);
  });
});

describe('collapseLoops', () => {
  it('cuts a decoder loop and keeps real repeats', () => {
    expect(collapseLoops(`Hola. ${'tú eres '.repeat(30)}fin`)).toBe(
      'Hola. tú eres tú eres fin'
    );
    expect(
      collapseLoops('o sea no no no significa nada, sabes, de verdad que no')
    ).toBe('o sea no no no significa nada, sabes, de verdad que no');
  });
});

describe('engine defaults', () => {
  it('uses q4 on the CPU and q4f16 on a GPU', () => {
    expect(defaultDtype('cpu')).toBe('q4');
    expect(defaultDtype('webgpu')).toBe('q4f16');
  });
  it('knows the 14 trained languages', () => {
    expect(COHERE_LANGUAGES.size).toBe(14);
    expect(COHERE_LANGUAGES.has('es')).toBe(true);
  });
  it('tells Cohere endpoints from Whisper ones by model name', () => {
    expect(endpointKind('cohere-transcribe-2.0-nano')).toBe('cohere');
    expect(endpointKind('Systran/faster-whisper-large-v3')).toBe('whisper');
  });
});

describe('splitAtQuiet', () => {
  it('cuts inside the quietest window before the limit and loses no samples', () => {
    const sr = 16000;
    const pcm = new Int16Array(70 * sr).fill(8000);
    pcm.fill(0, 50 * sr, 50 * sr + sr / 5); // a 200 ms pause at 50 s
    const parts = splitAtQuiet(pcm, 60 * sr);
    expect(parts.length).toBe(2);
    expect(parts[0].length / sr).toBeGreaterThan(49.9);
    expect(parts[0].length / sr).toBeLessThan(50.3);
    expect(parts.reduce((a, p) => a + p.length, 0)).toBe(pcm.length);
  });
  it('keeps short audio whole', () => {
    expect(splitAtQuiet(new Int16Array(16000), 60 * 16000).length).toBe(1);
  });
});

describe('segmenterOptions', () => {
  const server = [{ name: 'server', baseUrl: 'x', model: 'm' }];
  it('uses long pieces for files on a server, short phrases live', () => {
    expect(segmenterOptions(server, 'file').maxSec).toBe(30);
    expect(segmenterOptions(server).maxSec).toBe(20);
  });
});

describe('LiveTranscriber against a Cohere server', () => {
  let server: http.Server;
  let url = '';
  const seen: Array<{ prompt: boolean }> = [];
  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      const form = await new Request('http://x', {
        method: 'POST',
        headers: req.headers as Record<string, string>,
        // biome-ignore lint/suspicious/noExplicitAny: test stream.
        body: (await import('node:stream')).Readable.toWeb(req) as any,
        duplex: 'half',
      } as RequestInit).formData();
      seen.push({ prompt: form.has('prompt') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          text: 'hola mundo',
          segments: [{ text: 'hola mundo' }],
        })
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  afterAll(() => server.close());

  it('sends no prompt, accepts a fractional timeout and keeps long pieces', async () => {
    const tr = new LiveTranscriber({
      endpoints: [
        {
          name: 'server',
          baseUrl: url,
          model: 'cohere-transcribe-2.0-nano',
          kind: 'cohere',
          timeoutMs: 15_000,
        },
      ],
      language: 'es',
      vocabulary: ['Velora'],
    });
    // 191.1 s of samples: the timeout becomes a fraction before rounding (the 24-12 bug).
    tr.add({
      index: 0,
      startSec: 0,
      samples: new Int16Array(3_057_801),
      speechSec: 191,
      speechDb: 0,
    });
    await tr.drain();
    expect(tr.committedText()).toBe('hola mundo');
    expect(seen.every((s) => !s.prompt)).toBe(true);
  });

  it('reuses a preview as the final when the phrase closed with no new speech', async () => {
    const before = seen.length;
    const tr = new LiveTranscriber({
      endpoints: [
        {
          name: 'server',
          baseUrl: url,
          model: 'cohere-transcribe-2.0-nano',
          kind: 'cohere',
        },
      ],
      language: 'es',
      vocabulary: [],
    });
    const samples = new Int16Array(32_000);
    expect(tr.previewOpen(samples, '0:40')).toBe(true);
    tr.add({
      index: 0,
      startSec: 0,
      samples,
      speechSec: 2,
      speechDb: -20,
      tag: '0:40',
    });
    await tr.drain();
    expect(tr.committedText()).toBe('hola mundo');
    expect(tr.reused).toBe(1);
    expect(seen.length - before).toBe(1); // the preview was the only request
    // A different tag (more speech came after the preview) asks again.
    tr.previewOpen(samples, '0:41');
    tr.add({
      index: 1,
      startSec: 2,
      samples,
      speechSec: 2,
      speechDb: -20,
      tag: '0:50',
    });
    await tr.drain();
    await new Promise((r) => setTimeout(r, 50));
    expect(seen.length - before).toBe(3);
  });
});

describe('LiveTranscriber.retryFailed', () => {
  it('fills a phrase that failed on every endpoint once they answer again', async () => {
    let calls = 0;
    const flaky = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        calls++;
        if (calls <= 2) {
          res.writeHead(500);
          return res.end('restarting');
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: 'de vuelta' }));
      });
    });
    await new Promise<void>((r) => flaky.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(flaky.address() as AddressInfo).port}/v1`;
    const tr = new LiveTranscriber({
      endpoints: [
        { name: 'server', baseUrl: base, model: 'a', kind: 'cohere' },
        { name: 'server', baseUrl: base, model: 'b', kind: 'cohere' },
      ],
      language: 'es',
      vocabulary: [],
    });
    tr.on('error', () => {});
    tr.add({
      index: 0,
      startSec: 0,
      samples: new Int16Array(16000),
      speechSec: 1,
      speechDb: -20,
    });
    await tr.drain();
    expect(tr.committedText()).toBe('');
    expect(await tr.retryFailed()).toBe(1);
    expect(tr.committedText()).toBe('de vuelta');
    expect(tr.lastError).toBeUndefined();
    flaky.close();
  });
});

describe('collapseLoops and dictated numbers', () => {
  it('keeps repeated digits, which are dictation and not a loop', () => {
    const t = 'el código es 5 5 5 5 5 5 y luego 7 7 7 7 7 7 listo';
    expect(collapseLoops(t)).toBe(t);
  });
});
