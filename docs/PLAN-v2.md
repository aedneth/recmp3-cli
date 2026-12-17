# recmp3 v2: design

Status: **implemented in 2.0.0**. This document records the audit that motivated the rewrite, the measurements behind each decision, and the resulting architecture.

━━━

## 1 · Audit (measured)

Measured on the maintainer's own recordings, used as a reference workload.

### Usage
- 444 transcripts, 40.7 h of audio over about seven months.
  - The median note lasts 3.5 min; 10 % are longer than 13 min.
  - 250 are in Spanish (mic) and 194 in English (system audio, videos).
- The real daily flow had three steps:
  1. `recmp3`, which records only.
  2. `cd` into the recordings folder.
  3. `recmp3 transcribe --yes <file>`.

  `transcribe` needed the exact path, so it only worked from that folder.

### Accuracy failures
1. **The microphone is saturated, the biggest single cause.** ALSA `Internal Mic Boost` was at +30 dB and `Capture` at +30 dB. In the 4.5 min note, 31 % of the samples are clipped, and two other notes have 9 to 10 %. Whisper hears distorted audio.
2. **Words are cut on long files.** Groq `whisper-large-v3-turbo` drops the ending of accented words on long-form audio: «tambi», «versi», «est», «-ci» endings. Across the 250 Spanish notes that is 469 cut words, about 2.7 per 10 min, in 159 of the 250 files. The same audio sent in short phrases had 0 cut words.
3. **Names are misheard.** Without context, a product name like «Skylance» becomes «eskylanz». With a vocabulary in the Whisper prompt it comes out right, and the text gets punctuation.
4. **Whisper invents text on silence.** A 525 s file with no speech produced «Thank you. Thank you…». The old path sends everything, silence included.
5. **The LLM polish pass is unsafe as built.** It replaced real names with vocabulary terms (real words such as «Scale» and «Chill AI» became the vocabulary term «Skylance») and added markdown bold. It was disabled until the safe version in §3 passed the evaluation.

### Latency and limits
- The wait from save to text has a median of 12 s and a p90 of 47 s, because the whole file is uploaded after stopping.
- **The Groq free tier allows 100 requests per day per model**, not 2,000. Phrase-by-phrase transcription multiplies requests: a 4.5 min note becomes 14 requests. Heavy testing used up the quota in a day.

### Robustness
- A freeze or power-off loses the WAV header and any text that only lived in the clipboard.
- A project's dotenv file in the current directory was loaded by the CLI.

━━━

## 2 · Research (findings that drive the design)

- **Voice detection (VAD):**
  - The energy VAD fails on this saturated audio: no pauses are found in 7 of 10 files.
  - Silero VAD v5 (MIT) finds 10 to 15 real pauses per minute, and 0 % speech in the noise-only file.
  - A pure-TypeScript port of Silero matches ONNX Runtime with a max difference of 6.9e-6, using about 0.5 MB of float16 weights, no native dependency and about 4 % of one core. So it runs anywhere Node runs.
  - TEN VAD is rejected (license). WebRTC VAD is erratic on this audio.
- **Phrase policy:**
  - With Silero, phrases are 4 to 10 s with a 22 s cap; about 35 % of the audio (silence) is never sent; voice kept is ≥ 99.5 %.
  - Phrases that are too short (< 3 s) mishear names («s k lance»), so the minimum is 3 to 4 s.
- **Self-hosted Whisper on a spare GPU box** (RTX 4050, 6 GB, otherwise idle):
  - faster-whisper with large-v3 and turbo, both int8_float16 (about 4.5 GB VRAM).
  - Served by a ~100-line OpenAI-compatible service at `<server-ip>:8770` (see `docs/homelab-server.md`).
  - It needs no system packages: CUDA comes as pip wheels.
  - Estimated latency: 1.5 to 5 s per 40 s of audio.
  - No quota, no cost, and the audio stays inside a private network.
  - speaches was rejected for that machine: it needs Docker or Python 3.12, and the box had Podman without GPU support and Python 3.14.
- **Reference products:**
  - Wispr Flow: context-aware cleanup with a personal dictionary.
  - Superwhisper / MacWhisper: local models.
  - ElevenLabs Scribe: diarization and high accuracy.

  What we take from them: a personal dictionary, live text, a near-instant result on stop, everything saved, and the raw text always kept next to any cleaned version.

━━━

## 3 · Design

```
mic / system audio ─ ffmpeg (PCM) ─┬─ WAV on disk (header refreshed every 2 s)
                                   └─ Silero VAD (TS) ─ phrases ─┬─ self-hosted faster-whisper (primary, no quota)
                                                                 ├─ Groq large-v3-turbo     (fallback, 100/day)
                                                                 └─ Groq large-v3           (fallback, 100/day)
             phrase text ─ cleanup filters ─ running transcript (journaled to disk) ─ save ─ copy
                                                       └─ optional safe polish (raw always kept)
```

- **Capture:** one ffmpeg stream, raw PCM into Node. No more segment files plus concatenation; pause simply stops feeding.
- **Segmentation:** Silero v5 in pure TypeScript, with the improved energy VAD (100 Hz high-pass, relative threshold, hysteresis) as fallback.
  - Policy: hysteresis 0.5 / 0.35.
  - The pause needed to cut shrinks as the phrase grows.
  - Hard cap at 22 s, cut in the deepest probability valley.
  - Minimum 3 to 4 s.
  - Silence outside 200/300 ms of padding is not sent.
- **Transcription:** an ordered pool, 3 in flight.
  - The prompt is the vocabulary plus the tail of previous text.
  - Endpoint failover is quota-aware: a used-up endpoint is parked and the next takes over at once; if all are out, it fails fast with a clear message and the audio is kept.
  - Live previews of the sentence still being spoken run only on the self-hosted server.
- **Cleanup:**
  - Drop Whisper segments it flags itself (no_speech_prob, avg_logprob, compression_ratio).
  - Drop phrases with no voice, known subtitle hallucinations, and prompt echoes.
  - Catch repetition loops.
- **Polish:** only if it passes the eval in §4.
  - The safe version is constrained: punctuation, accents and cut words only.
  - A vocabulary replacement is allowed only when the heard word is phonetically close to the term (normalized edit distance), never a free rewrite.
  - No markdown. Raw text is always saved.
- **UX:**
  - `recmp3` alone records, transcribes live, saves and copies.
  - The TUI shows a scrolling waveform colored by speech, a level meter with clipping and no-audio warnings, and live text with the pending phrase dimmed.
  - Text is ready about 1 s after stop.
  - `recmp3 transcribe last | <name> | <path>` works from any directory and copies by default.
  - `recmp3 --system` replaces the hard-coded `recwatch` sink: it follows the current default output.
- **Durability:**
  - The WAV header is refreshed every 2 s.
  - The transcript is journaled to `<name>.partial.txt` while recording.
  - Re-transcribing moves the earlier transcript to `.prev.*`.
  - A `recmp3 recover` command transcribes any recording left without a transcript.
- **Mic check:** `recmp3 doctor` measures clipping and noise floor on a 3 s sample and suggests the ALSA levels; the TUI warns live.
- **Portability:**
  - No new native dependencies.
  - Linux (Pulse/PipeWire), macOS (AVFoundation) and Windows (DirectShow) share the PCM path.
  - The self-hosted server is optional; Groq or OpenAI alone still works.

━━━

## 4 · Evaluation and acceptance criteria

The eval set lives outside the repository and is never committed (private speech). It has 8 notes:
- the 4.5 min bug clip,
- a noise-only file,
- 2 English `recwatch` videos,
- 4 ordinary Spanish notes.

Each note has a reference transcript reviewed by hand.

| Criterion | Target |
|---|---|
| Cut words (truncation detector) | 0 |
| WER on Spanish notes vs the reference | ≤ old path minus 30 % (relative) |
| Names from the vocabulary, when said | ≥ 95 % right |
| Names NOT said that appear in the text | 0 (the polish bug) |
| Noise-only file | empty transcript |
| Save → text in clipboard (mic, self-hosted server) | p50 ≤ 1.5 s, p90 ≤ 3 s |
| Requests per minute of audio on Groq | ≤ 4 |
| Power-off mid-recording | WAV playable, journal has every finished phrase |
| VAD CPU on a laptop | ≤ 3 s per minute of audio |
| `tsc`, biome, vitest | green; old flows (`--legacy`, headless, MCP, `--json`) unchanged |

━━━

## 5 · Phases

| # | Phase | Done when |
|---|---|---|
| 0 | Eval set and references, plus the truncation, name and WER scripts | Baseline table for the old path |
| 1 | Self-hosted Whisper service (systemd, private bind) and runbook | `curl` verbose_json OK; latency measured |
| 2 | Silero TS VAD plus the energy fallback and phrase policy, with tests | VAD criteria in §4 |
| 3 | Engine: endpoint order, quota failover, cleanup filters, previews on the server | Eval: cut words 0, noise empty |
| 4 | Safe polish (constrained and phonetic-gated), or leave it off | No unsaid names; WER not worse |
| 5 | TUI polish, the `--system` mode, `recover`, the mic check in `doctor`, the README | Daily use for a day |
| 6 | Merge into master and release 2.0.0 | Checks green |

━━━

## 6 · Decisions

1. **Microphone gain:** lowering `Internal Mic Boost` from +30 to +10 dB and `Capture` to about +12 dB (with `amixer`, reversible) removes the clipping, but it also changes the level in calls. `recmp3 calibrate` automates this per source.
2. **Self-hosted Whisper service:** optional; uses about 4.5 GB of GPU memory with both models loaded.
3. **Groq Dev tier** as a paid fallback: whisper turbo costs about US$0.04 per hour of audio, so 40 h of audio would be about US$1.60. This removes the 100-per-day ceiling.
4. **Polish:** on by default only because the safe version passed §4 (0 names added, Spanish WER 7.5 % to 6.5 %); the raw text is always kept.
