import { z } from 'zod';

export const RecmpConfigSchema = z.object({
  version: z.literal(1).default(1),
  provider: z
    .object({
      default: z.enum(['groq', 'openai', 'local-whisper']).default('groq'),
      groq: z
        .object({
          model: z.string().default('whisper-large-v3-turbo'),
          baseUrl: z.string().optional(),
          timeoutMs: z.number().optional(),
        })
        .optional(),
      openai: z
        .object({
          model: z.string().default('whisper-1'),
          baseUrl: z.string().optional(),
          timeoutMs: z.number().optional(),
        })
        .optional(),
      /** Self-hosted OpenAI-compatible Whisper server (e.g. speaches on a GPU box). */
      server: z
        .object({
          baseUrl: z.string(),
          model: z.string().default('cohere-transcribe-2.0-nano'),
          timeoutMs: z.number().optional(),
          preferred: z.boolean().optional(),
          /** auto asks the server; cohere skips Whisper prompts and filters. */
          engine: z.enum(['auto', 'cohere', 'whisper']).default('auto'),
          /** Cohere only: clean drops fillers («eh», false starts); verbatim keeps them. */
          mode: z.enum(['clean', 'verbatim']).default('clean'),
        })
        .optional(),
      local: z
        .object({
          binPath: z.string().optional(),
          modelPath: z.string().optional(),
          language: z.string().optional(),
        })
        .optional(),
    })
    .prefault({}),
  audio: z
    .object({
      source: z.string().default('default'),
      sampleRate: z.literal(16000).default(16000),
      channels: z.literal(1).default(1),
      format: z.literal('wav').default('wav'),
      /** Per-source result of `recmp3 calibrate` (keyed by Pulse source name). */
      calibration: z
        .record(
          z.string(),
          z.object({
            volumePct: z.number().optional(),
            previousPct: z.number().optional(),
            peakDb: z.number(),
            noiseFloorDb: z.number(),
            clippingPct: z.number(),
            targetDb: z.number(),
            calibratedAt: z.string(),
          })
        )
        .optional(),
    })
    .prefault({}),
  output: z
    .object({
      recordingDir: z.string().optional(),
      namePrefix: z.string().default('rec'),
      keepAudio: z.boolean().default(true),
      saveTranscriptToFile: z.boolean().default(true),
    })
    .prefault({}),
  transcription: z
    .object({
      defaultLanguage: z.string().optional(),
      /** Names and terms to steer Whisper toward (merged with vocabulary.txt). */
      vocabulary: z.array(z.string()).default([]),
      /** LLM pass that fixes misheard words and punctuation (raw text is kept). */
      polish: z
        .object({
          // Safe polish (diff-level guard) passed the 17-12 eval: 0 names added,
          // WER es 7.5 % -> 6.5 %. qwen beat gpt-oss-120b, which translated English.
          enabled: z.boolean().default(true),
          model: z.string().default('qwen/qwen3.8-27b'),
          maxChars: z.number().default(24000),
        })
        .prefault({}),
      /** Live preview of the sentence still being spoken. */
      partials: z.boolean().default(true),
      chunking: z
        .object({
          enabled: z.boolean().default(true),
          chunkSeconds: z.number().default(600),
        })
        .prefault({}),
    })
    .prefault({}),
  ui: z
    .object({
      clipboardOnTranscribe: z.boolean().default(true),
      printOnTranscribe: z.boolean().default(true),
      color: z.enum(['auto', 'always', 'never']).default('auto'),
    })
    .prefault({}),
  consent: z
    .object({
      uploadsAcknowledged: z.boolean().default(false),
      acknowledgedAt: z.string().optional(),
    })
    .prefault({}),
});

export type RecmpConfig = z.infer<typeof RecmpConfigSchema>;
