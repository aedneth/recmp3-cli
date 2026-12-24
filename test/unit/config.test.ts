import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, resetConfigCache } from '../../src/config/load.js';

describe('config env overrides', () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env = { ...original };
    resetConfigCache();
  });

  afterEach(() => {
    process.env = original;
    resetConfigCache();
  });

  it('RECMP3_PROVIDER overrides default provider', async () => {
    process.env.RECMP3_PROVIDER = 'openai';
    process.env.OPENAI_API_KEY = 'sk-test-key';
    const cfg = await loadConfig();
    expect(cfg.provider.default).toBe('openai');
  });

  it('RECMP3_MODEL overrides groq model when provider is groq', async () => {
    process.env.RECMP3_PROVIDER = 'groq';
    process.env.RECMP3_MODEL = 'whisper-1';
    process.env.GROQ_API_KEY = 'gsk_test';
    const cfg = await loadConfig();
    expect(cfg.provider.groq?.model).toBe('whisper-1');
  });

  it('RECMP3_MODEL overrides openai model when provider is openai', async () => {
    process.env.RECMP3_PROVIDER = 'openai';
    process.env.RECMP3_MODEL = 'whisper-1';
    process.env.OPENAI_API_KEY = 'sk-test';
    const cfg = await loadConfig();
    expect(cfg.provider.openai?.model).toBe('whisper-1');
  });

  it('RECMP3_SOURCE sets audio source', async () => {
    process.env.RECMP3_SOURCE = 'alsa_input.test-device';
    process.env.GROQ_API_KEY = 'gsk_test';
    const cfg = await loadConfig();
    expect(cfg.audio.source).toBe('alsa_input.test-device');
  });

  it('RECMP3_WHISPER_BIN and RECMP3_WHISPER_MODEL populate provider.local', async () => {
    process.env.RECMP3_WHISPER_BIN = '/usr/local/bin/whisper-cli';
    process.env.RECMP3_WHISPER_MODEL = '/models/ggml-base.en.bin';
    const cfg = await loadConfig();
    expect(cfg.provider.local?.binPath).toBe('/usr/local/bin/whisper-cli');
    expect(cfg.provider.local?.modelPath).toBe('/models/ggml-base.en.bin');
  });

  it('loads defaults when no env vars set', async () => {
    // Remove all recmp3 vars
    delete process.env.RECMP3_PROVIDER;
    delete process.env.RECMP3_MODEL;
    delete process.env.RECMP3_SOURCE;
    const cfg = await loadConfig();
    expect(cfg.provider.default).toBe('groq');
    expect(cfg.audio.source).toBe('default');
  });
});

describe('parseKeepingValid', () => {
  it('drops only the invalid field and keeps the rest', async () => {
    const { parseKeepingValid } = await import('../../src/config/load.js');
    const c = parseKeepingValid({
      provider: {
        default: 'nope',
        server: { baseUrl: 'http://gpu:8771/v1', mode: 'clean' },
      },
      transcription: { defaultLanguage: 'es' },
    });
    expect(c.provider.default).toBe('groq');
    expect(c.provider.server?.baseUrl).toBe('http://gpu:8771/v1');
    expect(c.transcription.defaultLanguage).toBe('es');
  });
});

describe('parseKeepingValid, required and array fields', () => {
  it('drops a server block with no baseUrl but keeps the rest', async () => {
    const { parseKeepingValid } = await import('../../src/config/load.js');
    const c = parseKeepingValid({
      provider: { server: { model: 'x' } },
      transcription: { defaultLanguage: 'es' },
    });
    expect(c.provider.server).toBeUndefined();
    expect(c.transcription.defaultLanguage).toBe('es');
  });
  it('splices a bad array item instead of leaving a hole', async () => {
    const { parseKeepingValid } = await import('../../src/config/load.js');
    const c = parseKeepingValid({
      transcription: { defaultLanguage: 'es', vocabulary: ['Velora', 5] },
    });
    expect(c.transcription.vocabulary).toEqual(['Velora']);
    expect(c.transcription.defaultLanguage).toBe('es');
  });
});
