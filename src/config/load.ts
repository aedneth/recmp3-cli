import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { configFilePath, paths } from './paths.js';
import { type RecmpConfig, RecmpConfigSchema } from './schema.js';

let _config: RecmpConfig | null = null;

function applyEnvOverrides(config: RecmpConfig): RecmpConfig {
  const clone = structuredClone(config);

  if (process.env.RECMP3_PROVIDER) {
    const p = process.env.RECMP3_PROVIDER as 'groq' | 'openai';
    if (p === 'groq' || p === 'openai') clone.provider.default = p;
  }

  if (process.env.RECMP3_MODEL) {
    const model = process.env.RECMP3_MODEL;
    const provider = clone.provider.default;
    if (provider === 'groq') {
      clone.provider.groq = { ...clone.provider.groq, model };
    } else if (provider === 'openai') {
      clone.provider.openai = { ...clone.provider.openai, model };
    }
  }

  if (process.env.RECMP3_SOURCE) {
    clone.audio.source = process.env.RECMP3_SOURCE;
  }

  if (process.env.RECMP3_LANG) {
    clone.transcription.defaultLanguage = process.env.RECMP3_LANG;
  }

  if (process.env.RECMP3_OUTDIR) {
    clone.output.recordingDir = process.env.RECMP3_OUTDIR;
  }

  if (process.env.RECMP3_WHISPER_BIN) {
    clone.provider.local = {
      ...clone.provider.local,
      binPath: process.env.RECMP3_WHISPER_BIN,
    };
  }

  if (process.env.RECMP3_WHISPER_MODEL) {
    clone.provider.local = {
      ...clone.provider.local,
      modelPath: process.env.RECMP3_WHISPER_MODEL,
    };
  }

  return clone;
}

export async function loadConfig(): Promise<RecmpConfig> {
  if (_config) return _config;

  // Dev only: a project's dotenv file in the current directory must not change
  // the installed CLI's keys or settings, so it is read only with RECMP3_DEV=1.
  if (process.env.RECMP3_DEV === '1' && existsSync('.env')) {
    const { config: dotenvConfig } = await import('dotenv');
    dotenvConfig({ path: join(process.cwd(), '.env') });
  }

  let raw: unknown = {};
  if (existsSync(configFilePath)) {
    try {
      raw = JSON.parse(readFileSync(configFilePath, 'utf-8'));
    } catch {
      raw = {};
    }
  }

  const base = parseKeepingValid(raw);

  // Set default recording dir if not configured
  if (!base.output.recordingDir) {
    base.output.recordingDir = paths.recordings;
  }

  _config = applyEnvOverrides(base);
  return _config;
}

/** The recordings directory; loadConfig always fills it in. */
export function recordingDirOf(config: RecmpConfig): string {
  return config.output.recordingDir ?? paths.recordings;
}

export function resetConfigCache() {
  _config = null;
}

export async function saveConfig(config: RecmpConfig): Promise<void> {
  await mkdir(dirname(configFilePath), { recursive: true });
  await writeFile(
    configFilePath,
    `${JSON.stringify(config, null, 2)}\n`,
    'utf-8'
  );
  _config = config;
}

export async function loadConfigFile(): Promise<RecmpConfig | null> {
  if (!existsSync(configFilePath)) return null;
  try {
    const raw = JSON.parse(await readFile(configFilePath, 'utf-8'));
    const parsed = RecmpConfigSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const ENV_VAR: Record<'groq' | 'openai' | 'server', string> = {
  groq: 'GROQ_API_KEY',
  openai: 'OPENAI_API_KEY',
  /** Bearer token of your own `recmp3 serve --token-file` server. */
  server: 'RECMP3_SERVER_TOKEN',
};

/**
 * Resolve an API key with precedence: environment variable → OS keychain → undefined.
 * Env always wins so CI/agent overrides are honored without touching the keychain.
 */
export async function getApiKey(
  provider: 'groq' | 'openai' | 'server'
): Promise<string | undefined> {
  const fromEnv = process.env[ENV_VAR[provider]];
  if (fromEnv) return fromEnv;
  const { getSecret } = await import('../secrets/keychain.js');
  return getSecret(ENV_VAR[provider]);
}

/**
 * A bad field costs only that field: it is dropped (with a warning) and the
 * rest of the file is kept, instead of the whole config falling back to defaults.
 */
export function parseKeepingValid(raw: unknown): RecmpConfig {
  const value: unknown = structuredClone(raw ?? {});
  for (let round = 0; round < 50; round++) {
    const parsed = RecmpConfigSchema.safeParse(value);
    if (parsed.success) return parsed.data;
    let changed = false;
    for (const issue of parsed.error.issues) {
      const path = issue.path.map((k) =>
        typeof k === 'number' ? k : String(k)
      );
      process.stderr.write(
        `recmp3: ignoring config ${path.join('.') || '(root)'}: ${issue.message}\n`
      );
      if (dropAt(value, path)) changed = true;
    }
    if (!changed) break;
  }
  return RecmpConfigSchema.parse({});
}

/**
 * Removes the value at `path`. A key that is missing (a required field) takes
 * its parent object with it; an array item is spliced out, not left as a hole.
 */
function dropAt(root: unknown, path: Array<string | number>): boolean {
  for (let len = path.length; len > 0; len--) {
    let node: unknown = root;
    for (const k of path.slice(0, len - 1)) {
      if (node === null || typeof node !== 'object') return false;
      node = (node as Record<string | number, unknown>)[k];
    }
    if (node === null || typeof node !== 'object') continue;
    const key = path[len - 1];
    if (Array.isArray(node) && typeof key === 'number' && key < node.length) {
      node.splice(key, 1);
      return true;
    }
    if (Object.hasOwn(node, key)) {
      delete (node as Record<string | number, unknown>)[key];
      return true;
    }
  }
  return false;
}
