import fs from 'node:fs';
import pc from 'picocolors';
import {
  CohereEngine,
  type Device,
  ENGINE_VERSION,
  decodePcmWav,
  engineInstalled,
} from '../engine/cohere.js';
import { enginePaths, installEngine } from '../engine/install.js';

export async function runEngine(
  action: string,
  files: string[] = [],
  opts: { device?: string; lang?: string } = {}
): Promise<void> {
  const p = enginePaths();
  if (action === 'install') {
    process.stderr.write(
      pc.dim(
        `Installing the engine runtime ${ENGINE_VERSION} in ${p.engineDir}…\n`
      )
    );
    await installEngine((s) => process.stderr.write(pc.dim(s)));
    // Load once: downloads the model and reports the device that will be used.
    const e = new CohereEngine({
      ...p,
      devices: opts.device?.split(',') as Device[] | undefined,
    });
    await e.load();
    process.stdout.write(
      `${pc.green('Engine ready')} · ${e.model} on ${e.device}/${e.dtype} (${(e.loadMs / 1000).toFixed(1)} s to load)\n`
    );
    await e.dispose();
    return;
  }
  if (action === 'status') {
    const ok = engineInstalled(p.engineDir);
    process.stdout.write(
      `${ok ? pc.green('installed') : pc.yellow('not installed')} · runtime ${ENGINE_VERSION} · ${p.engineDir}\n`
    );
    return;
  }
  if (action === 'bench') {
    const e = new CohereEngine({
      ...p,
      devices: opts.device?.split(',') as Device[] | undefined,
    });
    await e.load();
    let sec = 0;
    let ms = 0;
    for (const f of files) {
      const audio = decodePcmWav(fs.readFileSync(f));
      if (!audio) throw new Error(`${f}: needs 16 kHz 16-bit PCM WAV`);
      const r = await e.transcribe({ audio, language: opts.lang });
      sec += r.durationSec;
      ms += r.ms;
      process.stdout.write(
        `${r.durationSec.toFixed(1)} s · ${r.ms} ms · ${r.text.slice(0, 100)}\n`
      );
    }
    process.stdout.write(
      `${e.device}/${e.dtype} · ${(sec / (ms / 1000)).toFixed(1)}x real time over ${sec.toFixed(0)} s\n`
    );
    await e.dispose();
    return;
  }
  throw new Error(`Unknown action "${action}". Use install, status or bench.`);
}
