import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';
import { paths } from '../config/paths.js';
import { ENGINE_PACKAGE, ENGINE_VERSION, engineInstalled } from './cohere.js';

/** Where the engine runtime and the model weights live (outside the CLI install). */
export function enginePaths(): { engineDir: string; cacheDir: string } {
  const base = process.env.RECMP3_ENGINE_DIR ?? join(paths.data, 'engine');
  return { engineDir: base, cacheDir: join(base, 'models') };
}

/** Installs the pinned runtime with npm into the engine folder. Idempotent. */
export async function installEngine(
  onLine: (s: string) => void = () => undefined
): Promise<string> {
  const { engineDir } = enginePaths();
  fs.mkdirSync(engineDir, { recursive: true });
  const pkgPath = join(engineDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    fs.writeFileSync(
      pkgPath,
      `${JSON.stringify({ name: 'recmp3-engine', private: true, type: 'module' }, null, 2)}\n`
    );
  }
  if (engineInstalled(engineDir)) {
    const v = JSON.parse(
      fs.readFileSync(
        join(
          engineDir,
          'node_modules',
          ...ENGINE_PACKAGE.split('/'),
          'package.json'
        ),
        'utf8'
      )
    ).version;
    if (v === ENGINE_VERSION) return engineDir;
  }
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  await new Promise<void>((resolve, reject) => {
    const p = spawn(
      npm,
      [
        'install',
        '--no-audit',
        '--no-fund',
        '--save-exact',
        `${ENGINE_PACKAGE}@${ENGINE_VERSION}`,
      ],
      {
        cwd: engineDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
      }
    );
    for (const s of [p.stdout, p.stderr])
      s.on('data', (d: Buffer) => onLine(d.toString()));
    p.on('error', reject);
    p.on('close', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`npm install exited with ${code}`))
    );
  });
  return engineDir;
}
