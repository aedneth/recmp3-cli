import { spawn } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { paths } from '../config/paths.js';
import { probeServer } from '../live/engine.js';
import { log } from '../log.js';
import { engineInstalled } from './cohere.js';
import { enginePaths } from './install.js';

/** `provider.server.baseUrl: "local"`: the engine on this machine. */
export const LOCAL_URL = 'http://127.0.0.1:8771/v1';
/** An auto-started server quits after this long without requests (frees the GPU). */
const IDLE_MIN = 30;

/**
 * Makes sure a local `recmp3 serve` answers, starting one in the background if
 * the engine is installed. Returns false when there is no engine to start.
 */
export async function ensureLocalServer(timeoutMs = 30_000): Promise<boolean> {
  if ((await probeServer(LOCAL_URL, undefined, 800)).ok) return true;
  if (!engineInstalled(enginePaths().engineDir)) return false;
  mkdirSync(paths.data, { recursive: true });
  const out = openSync(join(paths.data, 'serve.log'), 'a');
  const entry = process.argv[1];
  log.debug(`autostart: ${process.execPath} ${entry} serve`);
  const child = spawn(
    process.execPath,
    [
      entry,
      'serve',
      '--host',
      '127.0.0.1',
      '--port',
      '8771',
      '--idle-exit',
      String(IDLE_MIN),
    ],
    { detached: true, stdio: ['ignore', out, out] }
  );
  child.unref();
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 400));
    if ((await probeServer(LOCAL_URL, undefined, 800)).ok) return true;
    if (child.exitCode !== null) return false;
  }
  return false;
}
