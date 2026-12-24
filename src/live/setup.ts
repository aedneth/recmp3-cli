import { getApiKey } from '../config/load.js';
import type { RecmpConfig } from '../config/schema.js';
import { LOCAL_URL, ensureLocalServer } from '../engine/autostart.js';
import { ConfigError } from '../errors.js';
import { type Endpoint, endpointKind, probeServer } from './engine.js';
import { loadVocabulary } from './vocabulary.js';

const GROQ = 'https://api.groq.com/openai/v1';

/**
 * Transcription endpoints in priority order. A self-hosted OpenAI-compatible
 * server (`provider.server`, e.g. faster-whisper on your own GPU) goes first
 * when configured; the cloud provider is the fallback.
 */
export async function buildEndpoints(
  config: RecmpConfig,
  providerOverride?: string
): Promise<Endpoint[]> {
  const eps: Endpoint[] = [];
  const which = providerOverride ?? config.provider.default;
  const server = config.provider.server;
  // The self-hosted server leads unless a cloud provider was asked for explicitly.
  if (server?.baseUrl && server.preferred !== false && !providerOverride) {
    const local = server.baseUrl === 'local';
    const baseUrl = local ? LOCAL_URL : server.baseUrl;
    // «local»: the engine on this machine, started in the background on first use.
    if (local) await ensureLocalServer();
    const apiKey = local ? undefined : await getApiKey('server');
    const probe = await probeServer(baseUrl, apiKey);
    const kind =
      server.engine === 'auto'
        ? (probe.kind ?? endpointKind(server.model))
        : server.engine;
    eps.push({
      name: 'server',
      baseUrl,
      model: server.model,
      kind,
      mode: server.mode,
      apiKey,
      // Cohere answers a phrase in ~0.3 s: a dead server must not hold a phrase 15 s.
      // On a CPU it is ~1.3 s a phrase and requests queue behind each other.
      timeoutMs:
        server.timeoutMs ??
        (kind === 'cohere' ? (probe.device === 'cpu' ? 20_000 : 4000) : 15_000),
      down: !probe.ok,
    });
  }

  const groqKey = await getApiKey('groq');
  if (groqKey && which !== 'openai') {
    eps.push({
      name: 'groq',
      baseUrl: config.provider.groq?.baseUrl ?? GROQ,
      model: config.provider.groq?.model ?? 'whisper-large-v3', // eval 17-12: 8.4% vs 13.7% WER, 5 vs 57 invented words
      apiKey: groqKey,
      timeoutMs: config.provider.groq?.timeoutMs,
    });
    // Groq counts its daily quota per model: large-v3 is a second, independent budget.
    const first = eps[eps.length - 1];
    const second =
      first.model === 'whisper-large-v3'
        ? 'whisper-large-v3-turbo'
        : 'whisper-large-v3';
    eps.push({ ...first, model: second });
  }
  if (which === 'openai' || eps.length === 0) {
    const key = await getApiKey('openai');
    if (key) {
      eps.push({
        name: 'openai',
        baseUrl: config.provider.openai?.baseUrl ?? 'https://api.openai.com/v1',
        model: config.provider.openai?.model ?? 'whisper-1',
        apiKey: key,
        timeoutMs: config.provider.openai?.timeoutMs,
      });
    }
  }
  if (eps.length === 0) {
    throw new ConfigError(
      'No transcription endpoint available. Either transcribe on this machine (recmp3 engine install, then recmp3 config set provider.server.baseUrl local) or use the cloud (recmp3 config set-key groq --key <key>).'
    );
  }
  return eps;
}

/** `auto` (or empty) means detect; anything else is an ISO code. */
export function resolveLanguage(
  cli: string | undefined,
  config: RecmpConfig
): string | undefined {
  const l = cli ?? config.transcription.defaultLanguage;
  return !l || l === 'auto' ? undefined : l;
}

export function vocabulary(config: RecmpConfig): string[] {
  return loadVocabulary(config.transcription.vocabulary);
}

export async function polishKey(): Promise<string | undefined> {
  return getApiKey('groq');
}

/**
 * Phrase length policy. A self-hosted server has no quota, so phrases stay short
 * (faster live text). Cloud quotas are counted per request, so phrases are longer
 * (fewer requests) while staying far below the long-form length where Whisper
 * starts cutting words.
 */
export function segmenterOptions(
  endpoints: Endpoint[],
  use: 'live' | 'file' = 'live'
): {
  minSec: number;
  targetSec?: number;
  maxSec: number;
} {
  // A whole file on the self-hosted server: nobody waits for each phrase, so
  // fewer, longer pieces (Cohere Transcribe takes up to 35 s at once). 24-12:
  // 191 s of speech in 17 s with 3.5/20 s phrases.
  if (use === 'file' && endpoints[0]?.name === 'server')
    return { minSec: 16, targetSec: 24, maxSec: 30 };
  // Phase 2 eval: server 3.5/20 s (6.9 % WER, 5 req/min), cloud 12/18/26 s (2.7 req/min).
  return endpoints[0]?.name === 'server'
    ? { minSec: 3.5, maxSec: 20 }
    : { minSec: 12, targetSec: 18, maxSec: 26 };
}
