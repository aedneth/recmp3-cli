import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { log } from '../log.js';

/**
 * Local speech recognition with Cohere Transcribe 2 (Apache 2.0) through
 * transformers.js + ONNX Runtime. Runs on any GPU with WebGPU (Vulkan on Linux,
 * Metal on macOS, D3D12 on Windows), on NVIDIA through CUDA, or on the CPU.
 *
 * The runtime (~400 MB with its native binaries) is not a dependency of the
 * CLI: `recmp3 engine install` puts it in its own folder, so users who only
 * call a cloud API never download it.
 */

export const ENGINE_PACKAGE = '@huggingface/transformers';
/** First release line with `cohere_asr_v2` and the WebGPU encoder-cache fix. */
export const ENGINE_VERSION = '4.4.0-next.2';

export const COHERE_MODELS = {
  nano: 'onnx-community/cohere-transcribe-2.0-nano-ONNX',
  full: 'onnx-community/cohere-transcribe-2.0-ONNX',
} as const;

/** Languages the model was trained on; anything else goes to auto-detection. */
export const COHERE_LANGUAGES = new Set([
  'ar',
  'de',
  'el',
  'en',
  'es',
  'fr',
  'it',
  'ja',
  'ko',
  'nl',
  'pl',
  'pt',
  'vi',
  'zh',
]);

export type Device = 'webgpu' | 'cuda' | 'cpu';
export type Dtype = 'q4f16' | 'q4' | 'fp32';
export type TranscriptMode = 'verbatim' | 'clean';

export interface EngineOptions {
  model?: string;
  /** Order to try. Default: webgpu, cuda, cpu. */
  devices?: Device[];
  dtype?: Dtype;
  engineDir: string;
  cacheDir: string;
}

export interface EngineRequest {
  audio: Float32Array; // 16 kHz mono
  language?: string;
  mode?: TranscriptMode;
  words?: boolean;
  /** Aborted before its turn (the client hung up): skipped, never run. */
  signal?: AbortSignal;
}

/** «es-MX», «ES», «spa» → «es»; undefined when the model was not trained on it. */
export function normalizeLanguage(l?: string): string | undefined {
  if (!l) return undefined;
  const base = l.toLowerCase().split(/[-_]/)[0];
  const three: Record<string, string> = {
    spa: 'es',
    eng: 'en',
    fra: 'fr',
    fre: 'fr',
    deu: 'de',
    ger: 'de',
    ita: 'it',
    por: 'pt',
    nld: 'nl',
    dut: 'nl',
    pol: 'pl',
    jpn: 'ja',
    kor: 'ko',
    zho: 'zh',
    chi: 'zh',
    ara: 'ar',
    vie: 'vi',
    ell: 'el',
    gre: 'el',
  };
  const code = three[base] ?? base;
  return COHERE_LANGUAGES.has(code) ? code : undefined;
}

export const DEVICES: readonly Device[] = ['webgpu', 'cuda', 'cpu'];

export interface EngineWord {
  word: string;
  startSec: number;
  endSec: number;
}

export interface EngineResult {
  text: string;
  language?: string;
  words?: EngineWord[];
  durationSec: number;
  ms: number;
}

interface PipelineOutput {
  text?: string;
  chunks?: Array<{ text: string; timestamp: [number, number] }>;
}
type Pipeline = (
  audio: Float32Array,
  opts: Record<string, unknown>
) => Promise<PipelineOutput>;

/** Default dtype per device: f16 needs shader-f16 or CUDA; the CPU runs q4 faster than q4f16. */
export function defaultDtype(device: Device): Dtype {
  return device === 'cpu' ? 'q4' : 'q4f16';
}

/** Version of the runtime installed in `engineDir`, if any. */
export function installedEngineVersion(engineDir: string): string | undefined {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(
        path.join(
          engineDir,
          'node_modules',
          ...ENGINE_PACKAGE.split('/'),
          'package.json'
        ),
        'utf8'
      )
    ) as { version?: string };
    return pkg.version;
  } catch {
    return undefined;
  }
}

/** Installed at the version this recmp3 was tested with. */
export function engineInstalled(engineDir: string): boolean {
  return installedEngineVersion(engineDir) === ENGINE_VERSION;
}

async function loadRuntime(engineDir: string) {
  // The engine folder first, then a copy next to the CLI (development installs).
  const local = path.join(
    engineDir,
    'node_modules',
    ...ENGINE_PACKAGE.split('/')
  );
  if (fs.existsSync(local)) {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(local, 'package.json'), 'utf8')
    );
    const entry =
      pkg.exports?.['.']?.node?.import?.default ??
      pkg.exports?.['.']?.node?.import ??
      pkg.module;
    return import(
      pathToFileURL(
        path.join(
          local,
          typeof entry === 'string' ? entry : 'dist/transformers.node.mjs'
        )
      ).href
    );
  }
  try {
    return await import(ENGINE_PACKAGE);
  } catch {
    throw new Error(
      'The local engine is not installed. Run "recmp3 engine install" (about 400 MB, once).'
    );
  }
}

/**
 * One model on one device. Calls run one at a time: a single GPU gains
 * nothing from overlapping requests, and the queue keeps memory flat.
 */
export class CohereEngine {
  device?: Device;
  dtype?: Dtype;
  readonly model: string;
  private asr?: Pipeline;
  private chain: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  loadMs = 0;

  constructor(private opts: EngineOptions) {
    this.model = opts.model ?? COHERE_MODELS.nano;
  }

  get queued(): number {
    return this.waiting;
  }

  /** Waiting plus running: zero only when nothing is being transcribed. */
  get busy(): number {
    return this.waiting + this.running;
  }
  private running = 0;

  /** Loads the model on the first device that works and warms it up. */
  async load(): Promise<void> {
    if (this.asr) return;
    const t0 = performance.now();
    const tjs = await loadRuntime(this.opts.engineDir);
    tjs.env.cacheDir = this.opts.cacheDir;
    if (process.platform === 'linux') pinNvidiaVulkan();
    const errors: string[] = [];
    // Without shader-f16 a GPU still runs q4 (f32 activations): try it before
    // leaving the GPU for the CPU, which is 5x slower.
    const tries: Array<[Device, Dtype]> = [];
    for (const device of this.opts.devices ?? DEVICES) {
      if (this.opts.dtype) tries.push([device, this.opts.dtype]);
      else {
        tries.push([device, defaultDtype(device)]);
        if (device === 'webgpu') tries.push([device, 'q4']);
      }
    }
    for (const [device, dtype] of tries) {
      let asr: unknown;
      try {
        asr = await tjs.pipeline(
          'automatic-speech-recognition',
          this.model,
          // transformers.js already keeps the decoder KV cache on the GPU. Forcing
          // every output there is 8 % faster but breaks word timestamps, whose
          // alignment logits must be read on the CPU (measured 24-12).
          { device, dtype }
        );
        // A second of silence proves the device really runs the graph.
        await (asr as Pipeline)(new Float32Array(16000), { language: 'en' });
        this.asr = asr as Pipeline;
        this.device = device;
        this.dtype = dtype;
        break;
      } catch (err) {
        errors.push(
          `${device}/${dtype}: ${String(err).split('\n')[0].slice(0, 200)}`
        );
        log.debug(`engine: ${device} failed: ${String(err)}`);
        // biome-ignore lint/suspicious/noExplicitAny: runtime object.
        await (asr as any)?.dispose?.().catch?.(() => undefined);
      }
    }
    if (!this.asr)
      throw new Error(`No device could run the model. ${errors.join(' · ')}`);
    this.loadMs = Math.round(performance.now() - t0);
  }

  transcribe(req: EngineRequest): Promise<EngineResult> {
    this.waiting++;
    const run = this.chain.then(async () => {
      this.waiting--;
      this.running++;
      try {
        return await this.runOne(req);
      } finally {
        this.running--;
      }
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async runOne(req: EngineRequest): Promise<EngineResult> {
    {
      if (req.signal?.aborted) throw new Error('aborted: the client hung up');
      if (req.audio.length < 1600) {
        // Under 0.1 s there is nothing to transcribe.
        return { text: '', durationSec: req.audio.length / 16000, ms: 0 };
      }
      await this.load();
      const t0 = performance.now();
      const language = normalizeLanguage(req.language);
      const sec = req.audio.length / 16000;
      const out = await (this.asr as Pipeline)(req.audio, {
        ...(language ? { language } : {}),
        // Near-silence can send the decoder into a loop («tú eres tú eres…»
        // to the token limit, 24-12). Speech runs about 5 tokens a second;
        // pieces the model takes in one window get a cap well above that.
        ...(sec <= 35 ? { max_new_tokens: Math.ceil(sec * 12) + 24 } : {}),
        transcript_mode: req.mode ?? 'verbatim',
        ...(req.words ? { return_timestamps: 'word' } : {}),
      });
      const words: EngineWord[] | undefined = req.words
        ? (out.chunks ?? []).map(
            (c: { text: string; timestamp: [number, number] }) => ({
              word: c.text,
              startSec: c.timestamp[0],
              endSec: c.timestamp[1],
            })
          )
        : undefined;
      return {
        text: collapseLoops(String(out.text ?? '').trim()),
        language,
        words,
        durationSec: req.audio.length / 16000,
        ms: Math.round(performance.now() - t0),
      };
    }
  }

  async dispose(): Promise<void> {
    // biome-ignore lint/suspicious/noExplicitAny: runtime object.
    await (this.asr as any)?.dispose?.();
    this.asr = undefined;
  }
}

/**
 * On hybrid laptops and headless servers the Vulkan loader also tries the
 * software (lavapipe) and integrated drivers, and Dawn may pick the wrong one.
 * When the NVIDIA driver is present and the user set nothing, use only it.
 */
function pinNvidiaVulkan(): void {
  if (process.env.VK_ICD_FILENAMES || process.env.VK_DRIVER_FILES) return;
  for (const p of [
    '/usr/share/vulkan/icd.d/nvidia_icd.json',
    '/etc/vulkan/icd.d/nvidia_icd.json',
  ]) {
    if (fs.existsSync(p) && fs.existsSync('/dev/nvidia0')) {
      process.env.VK_DRIVER_FILES = p;
      process.env.VK_ICD_FILENAMES = p;
      return;
    }
  }
}

/** Decodes a 16-bit PCM WAV buffer to 16 kHz mono float samples, or undefined if it is not one. */
export function decodePcmWav(buf: Buffer): Float32Array | undefined {
  if (
    buf.length < 44 ||
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WAVE'
  )
    return undefined;
  let off = 12;
  let fmt:
    | { channels: number; rate: number; bits: number; format: number }
    | undefined;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const len = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(off + 8),
        channels: buf.readUInt16LE(off + 10),
        rate: buf.readUInt32LE(off + 12),
        bits: buf.readUInt16LE(off + 22),
      };
    } else if (id === 'data') {
      if (!fmt || fmt.format !== 1 || fmt.bits !== 16 || fmt.rate !== 16000)
        return undefined;
      // Streaming writers leave the size at 0 or 0xFFFFFFFF: read to the end.
      const end =
        len === 0 || len === 0xffffffff
          ? buf.length
          : Math.min(buf.length, off + 8 + len);
      const frames = Math.floor((end - off - 8) / (2 * fmt.channels));
      const out = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        let s = 0;
        for (let c = 0; c < fmt.channels; c++)
          s += buf.readInt16LE(off + 8 + 2 * (i * fmt.channels + c));
        out[i] = s / fmt.channels / 32768;
      }
      return out;
    }
    off += 8 + len + (len & 1);
  }
  return undefined;
}

/**
 * Cuts a decoder loop: a run of 1 to 6 words repeated more than 4 times in a
 * row keeps 2 copies. Real speech repeats («no no no») but not that often.
 */
export function collapseLoops(text: string): string {
  const words = text.split(/\s+/);
  if (words.length < 10) return text;
  for (let n = 1; n <= 6; n++) {
    for (let i = 0; i + n * 5 <= words.length; i++) {
      const unit = words
        .slice(i, i + n)
        .join(' ')
        .toLowerCase();
      if (/^[\d\s.,]+$/.test(unit)) continue; // «5 5 5 5 5» is dictation
      let reps = 1;
      while (
        words
          .slice(i + reps * n, i + (reps + 1) * n)
          .join(' ')
          .toLowerCase() === unit
      )
        reps++;
      if (reps > 4) {
        words.splice(i + 2 * n, (reps - 2) * n);
        return collapseLoops(words.join(' '));
      }
    }
  }
  return words.join(' ');
}
