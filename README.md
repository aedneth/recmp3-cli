# recmp3-cli

[![CI](https://github.com/aedneth/recmp3-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/aedneth/recmp3-cli/actions/workflows/ci.yml)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)
[![version](https://img.shields.io/badge/version-2.1.0-blue)](https://github.com/aedneth/recmp3-cli/releases)

Record audio from any terminal, transcribe it live on your own GPU (Cohere Transcribe 2, open weights) or in the cloud (Groq, OpenAI), get developer-ready output.
A first-class tool for **both humans and terminal AI agents** — every interactive flow has a
fully non-interactive, JSON-emitting equivalent, plus a built-in MCP server.

```
recmp3                      # record, transcribe live while you talk, save, copy
recmp3 transcribe last      # re-transcribe the newest recording from any directory
recmp3 record --system      # capture what you hear (videos, calls) instead of the mic
```

`recmp3` with no arguments is the whole daily flow: press Enter and the text is in your
clipboard about a second later. Everything is saved to disk as it goes, so a freeze or a
power cut costs you at most the last few seconds (see [`recover`](#recmp3-recover)).

## What it does

- **Records** audio with pause/resume using an Ink TUI (runs in your current terminal — no popup windows)
- **Transcribes live**: voice activity detection (Silero v5, pure TypeScript, no native deps) cuts the audio into phrases, and each phrase is transcribed while you speak. Silence is never sent, so the model cannot invent text on it
- **Fails over** between your own server (`recmp3 serve`), Groq and OpenAI, parking an endpoint whose quota ran out and retrying failed phrases before the transcript is final
- **Cleans up** the text: vocabulary replacement, a safe LLM polish (raw text always kept next to it), clipboard on stop
- **Protects your recordings**: the WAV header is refreshed every 2 s and the running transcript is journaled to `<name>.partial.txt`
- **Formats** output with 7 developer templates: `claude-code`, `prd`, `bug`, `meeting-notes`, `todo`, `commit-message`, `raw`
- **Cross-platform:** Linux (PulseAudio/PipeWire), macOS (AVFoundation), Windows (DirectShow)
- **Agent-native:** global `--json` envelopes, `--yes`, deterministic exit codes, stdin/stdout piping, a discoverable `manifest`, and an MCP server — see [Agent & scripting use](#agent--scripting-use)
- **Local option:** `--provider local-whisper` transcribes on-device via whisper.cpp (no upload)
- **Own speech server:** `recmp3 serve` runs Cohere Transcribe 2 Nano (open weights, Apache 2.0) on any GPU through WebGPU, or on the CPU, behind an OpenAI-compatible API — see [Self-hosted engine](#self-hosted-engine)

## How fast and how accurate

Measured on one laptop GPU (NVIDIA RTX 4050, 6 GB) with real dictation, comparing v2.1 (Cohere Transcribe 2 Nano) with what recmp3 did before. The recordings are private, so these exact numbers cannot be re-run by others; [How it is tested](#how-it-is-tested) shows how to measure the same things on your own audio.

**Speed**

| What you wait for | Before | v2.1 |
|---|---|---|
| The server transcribing one spoken phrase | 376 ms | 246 ms |
| Final text of a phrase after you stop talking, while dictating | 1.8 s | 0.5 s |
| Text in your clipboard after you press Enter | 0.9 s | 0.3 s |
| A 31-minute recording | 53 s | 36 s |
| `recmp3` starting up | 1.06 s | 0.09 s |

The first and fourth rows compare engines: Whisper large-v3-turbo against Cohere 2 Nano, on 60 phrases and 31 minutes of Spanish dictation. The two live rows compare the live pipeline before and after v2.1's changes on the same engine, by playing a recording into a live session at real speed (median per phrase): when you pause, the last preview already holds the phrase and becomes its final text. The last row is the CLI itself. Upload time to a server on another machine is not included; on a slow network it can add more than all of the above.

**Accuracy**

| On 8 hand-corrected notes (22 min, Spanish and English, one speaker) | v2.0 (Whisper large-v3) | v2.1 (Cohere 2 Nano) |
|---|---|---|
| Spanish: words wrong (word error rate) | 7.3 % | 8.1 % |
| English: words wrong | 1.4 % | 0.8 % |
| Names and product terms written right | 31 of 40 | 32 of 40 |
| Words that were never said | 9 | 0 |
| 9 minutes of background noise sent as one file, without the voice detector | 32 invented words | 0 words |

"Words wrong" counts every replaced, missing or extra word against a transcript corrected by hand. Filler sounds (eh, mmm) are left out on both sides, and both runs went through the same vocabulary pass. Whisper's numbers come from v2.0's live path (phrase by phrase, with the vocabulary prompt); Cohere's from sending each note whole. In the live path the voice detector never sends noise, so Whisper writes nothing there either; the last row shows what each model does when it does get noise. Eight notes is a small sample: read it as about the same accuracy, Spanish a little behind and English a little ahead, with no invented text and no daily quota.

## How it is tested

**Automated, on every push.** `npm test` runs 217 unit tests (vitest). GitHub Actions runs them on Linux, macOS and Windows with Node 20, 22 and 24, together with the type check, the linter, `npm audit` and the build. They cover, among others:

- the voice detector that cuts speech into phrases, using Silero's real weights;
- the Cohere engine's guards: repetition loops, language codes, audio too short to transcribe;
- the vocabulary and polish rules (the polish is never allowed to add names or markdown);
- loading and repairing the config file, so one bad field never wipes the rest;
- recovering a recording after a crash or power cut;
- the JSON envelopes, exit codes and MCP server that agents rely on.

**On real hardware, by hand.** These need a GPU, a microphone or private audio, so they are not in CI. Each one runs on your own machine and recordings:

| Command | What it tells you |
|---|---|
| `recmp3 engine bench a.wav b.wav` | How fast the engine runs on your device, per file and in total (times real time) |
| `npx tsx scripts/simulate-live.ts rec.wav 60` | Plays a recording into a live session at real speed and reports how long each phrase waits for its final text |
| `npx tsx scripts/eval-text/score.mts <run>` | Word error rate, names, invented words and noise against your own hand-corrected transcripts (setup in the script's header) |
| `npx tsx scripts/eval-vad/eval.mts` | The TypeScript voice detector against the reference Silero model |
| `recmp3 doctor` | Microphone, ffmpeg, keys, and whether your server answers and on which device |

The server's limits (token, file size, bad or hostile input, a client hanging up) were also checked by hand against a running `recmp3 serve`.

## Requirements

- Node.js ≥ 20
- ffmpeg ≥ 4.4 (`sudo apt install ffmpeg` / `brew install ffmpeg`)
- One way to transcribe: your own `recmp3 serve` (any GPU through WebGPU, or the CPU; see [Self-hosted engine](#self-hosted-engine)), or a Groq API key (free tier works, console.groq.com), or an OpenAI key

## Installation

```bash
npm install -g recmp3-cli
```

Or build from source:

```bash
git clone https://github.com/aedneth/recmp3-cli
cd recmp3-cli
npm install && npm run build && npm link
```

Then choose how to transcribe. On your own GPU or CPU, with no account and no upload:

```bash
recmp3 engine install                               # one time, about 370 MB
recmp3 config set provider.server.baseUrl local
```

Or in the cloud: put a free Groq key in `GROQ_API_KEY` (in your shell profile), or run `recmp3 config set-key groq`.

Verify the install:

```bash
recmp3 doctor
```

## Commands

### `recmp3` / `recmp3 record`

Bare `recmp3` is the same as `recmp3 record`: record, transcribe live, polish, save, copy.

```
recmp3 record [options]

Options:
  -n, --name <name>        Output filename stem (e.g. "my-idea")
  -o, --out <dir>          Output directory
  -t, --transcribe         Transcribe immediately after recording
  --mp3                    Save as MP3 instead of WAV
  --provider <name>        Override provider (groq, openai, local-whisper)
  --lang <code>            Force language code (e.g. es, en)
  --source <id>            Audio source id, or "auto" for the best physical mic
  --system                 Record system audio: the monitor of the current default output
  --raw                    Skip the polish pass (the raw transcript is always kept anyway)
  --legacy                 Old record-then-transcribe path
  --duration <seconds>     Headless: record N seconds then stop (no TUI)
  --no-tui                 Force headless capture (record until Ctrl+C)
  --no-copy / --no-print   Don't copy / don't print the transcript
  -y, --yes                Skip upload consent prompt
```

> **Tip:** `recmp3 record --source auto` selects your real microphone automatically,
> skipping the generic `default` device and system-audio `.monitor` sources.
> Run `recmp3 sources` to see every device and which one is `(recommended)`.

Controls while recording:
- `p` or Space — pause / resume
- `s` or Enter — save and finish
- `c` or Escape — cancel (discard recording)
- Ctrl+C — cancel
- `e` or Tab — edit the transcript while it records: arrows move, Backspace or Ctrl+W delete,
  type to insert, Escape to stop editing, Enter to save. New phrases keep landing at the end,
  and one-word fixes to names and terms are learned into `vocabulary.txt`.

### `recmp3 transcribe <file>`

Transcribe an existing recording phrase by phrase. `<file>` can be a path, a recording name
(`rec-2026-12-17_09-30-00`, with or without extension), `last`, or `-` for stdin. Names and
`last` resolve against the recordings directory, so it works from any folder. The text is
copied to the clipboard by default (`--no-copy` to opt out) and printed to stdout.

```bash
recmp3 transcribe last
recmp3 transcribe rec-2026-12-17_09-30-00 --no-copy
recmp3 transcribe meeting.wav | recmp3 prompt - --template prd
```

An earlier transcript is never destroyed: re-transcribing moves it to `<name>.prev.txt`.

### `recmp3 recover`

Finds recordings in the recordings directory that have audio but no `.txt`, or a leftover
`.partial.txt` (the session was interrupted), repairs a stale WAV header and transcribes them
with the same live path. If transcription fails, the partial text is kept as the transcript.

```bash
recmp3 recover --dry-run     # list what would be recovered
recmp3 recover --last 3      # only the newest three
recmp3 recover               # all of them
```

### `recmp3 calibrate`

Fixes the most common cause of bad transcripts: a saturated microphone. Speak normally for
5 seconds; recmp3 sets the volume of **that source only** (so headsets are unaffected) such
that speech peaks land near -6 dBFS, and stores the result in `audio.calibration[<source>]`.

```bash
recmp3 calibrate              # listen, set the source volume, save
recmp3 calibrate --dry-run    # measure and show the change, apply nothing
```

Linux (PulseAudio/PipeWire) only sets the volume (`pactl set-source-volume`); on macOS and
Windows it reports the levels and what to change. If the sample was clipping, the first run is
a step down: run it again to fine-tune. If it still clips, the analog mic boost is too high
(`alsamixer`). The command prints the exact undo.

### `recmp3 prompt <file>`

Apply a developer template to a transcript or text file. No network call — purely deterministic formatting.

```bash
recmp3 prompt transcript.txt --template claude-code
recmp3 prompt transcript.txt --list-templates
```

**Available templates:** `raw`, `claude-code`, `prd`, `bug`, `meeting-notes`, `todo`, `commit-message`

### `recmp3 sources`

List available audio input devices for the current platform.

```bash
recmp3 sources
recmp3 sources --json
```

### `recmp3 doctor`

Run system checks: Node version, platform support, ffmpeg version, audio backend, config file, API key, provider connectivity, a **3-second microphone check** and the recordings directory.

The microphone check records 3 s from the resolved source and reports the noise floor, the clipping percentage and the peak (plus the Pulse source volume on Linux). Above 0.5 % clipping or a floor above -35 dBFS it warns and suggests lowering that source, for example:

```
! Microphone (3 s sample)  alsa_input.pci-… · floor -39 dBFS · peak -28 dBFS · clipping 0.0 % · volume 50 %
    clipping 12.0 % (limit 0.5 %): the input is too hot
    lower this source only (headsets are unaffected): pactl set-source-volume alsa_input.pci-… 32%  — or run: recmp3 calibrate
```

`recmp3 doctor --no-mic` skips the sample.

### `recmp3 config`

```bash
recmp3 config init          # Setup (interactive, or flag-driven: --provider/--lang/--outdir/--key)
recmp3 config show          # Display current config (API key redacted)
recmp3 config path          # Print config file path
recmp3 config set <k> <v>   # Set a config key
recmp3 config set-key groq --key gsk_...   # Store an API key in the OS keychain
```

## Agent & scripting use

Every command is usable by AI agents (Claude Code, Codex, Gemini CLI, …) and shell scripts
with no TTY and no prompts. See [`docs/AGENTS.md`](docs/AGENTS.md) for the full reference.

```bash
# Stable JSON envelope on stdout; chatter on stderr
recmp3 transcribe meeting.wav --json --yes | jq -r .data.text

# Compose via pipes: transcribe → template
recmp3 transcribe meeting.wav --json --yes | jq -r .data.text | recmp3 prompt - --template prd

# Headless recording (no Ink TUI)
recmp3 record --duration 5 --json --yes

# Discover the command/tool surface
recmp3 manifest --json
```

**Exit codes:** `0` success · `1` unknown · `2` config · `3` audio/ffmpeg · `4` transcription ·
`5` network · `6` local-whisper · `7` input · `130` user abort.

### MCP server

`recmp3` ships a Model Context Protocol server over stdio. Register it with any MCP client:

```jsonc
{ "mcpServers": { "recmp3": { "command": "recmp3", "args": ["mcp"] } } }
```

Tools: `recmp3_transcribe`, `recmp3_prompt`, `recmp3_sources`, `recmp3_doctor`,
`recmp3_config_show`, `recmp3_record`, `recmp3_recover`, `recmp3_manifest`.

### Local, no-upload transcription

```bash
export RECMP3_WHISPER_BIN=/usr/local/bin/whisper-cli   # whisper.cpp binary
export RECMP3_WHISPER_MODEL=/models/ggml-base.en.bin
recmp3 transcribe clip.wav --provider local-whisper --json
```

## Use Cases

### Transcribe reels, TikToks, videos or calls (`--system`)

`--system` records what you hear instead of the microphone. It resolves the **monitor of the
current default output** each time you run it, so it follows headphones, HDMI and Bluetooth
switches with nothing hard-coded. Linux (PulseAudio/PipeWire) only; on macOS and Windows pass
`--source` with a loopback device. Language is auto-detected (a video is rarely in your
language).

```bash
alias recwatch='recmp3 record --system'
```

1. Add the alias to `~/.bashrc`.
2. Open the video, run `recwatch`, watch it.
3. Press Enter: the transcript is printed and copied.

## Configuration

Config file location:
- Linux: `~/.config/recmp3/config.json`
- macOS: `~/Library/Preferences/recmp3/config.json`
- Windows: `%APPDATA%\recmp3\config.json`

### Vocabulary

Names and terms the model keeps getting wrong go in `vocabulary.txt` next to `config.json`
(`~/.config/recmp3/vocabulary.txt` on Linux), one per line. They drive a deterministic
replacement pass; with a Whisper provider they also steer it through its prompt (Cohere takes
no prompt). After a colon, list the known
mishearings; those are always replaced by the term. `#` starts a comment.

```
Skylance
Claude Code: cloud code, clod code
Norvex: norvex, norbex   # brand
```

You can also list terms under `transcription.vocabulary` in the config file.

### Self-hosted Whisper server (optional, legacy)

Recommended instead: `recmp3 serve` ([Self-hosted engine](#self-hosted-engine)), faster and with no Python. A faster-whisper server on a GPU box (OpenAI-compatible, no quota, audio stays on your
network) goes first in the endpoint order; Groq and OpenAI are the fallbacks. Setup and
runbook: [`docs/homelab-server.md`](docs/homelab-server.md). The server listens on the address
in the `WHISPER_HOST` environment variable (default `127.0.0.1`, port `WHISPER_PORT`, default
8770); set it to a private interface, never a public one. Point recmp3 at it:

```json
"provider": {
  "server": {
    "baseUrl": "http://<server-ip>:8770/v1",
    "model": "Systran/faster-whisper-large-v3"
  }
}
```

Set `"preferred": false` to keep it as a fallback instead. The server is optional: Groq or
OpenAI alone still works.

### Polish

After transcription, a polish pass fixes punctuation, accents, cut words and vocabulary. It is
constrained: a deterministic vocabulary stage always runs offline, and the LLM stage only makes
changes that pass a diff-level guard (no invented names, no markdown). **The raw transcript is
always kept** as `<name>.raw.txt` when polish changed anything.

- Off for one run: `--raw`
- Off for good: `recmp3 config set transcription.polish.enabled false` (the vocabulary stage still runs)
- The LLM stage runs on Groq (same key as transcription); without a key, or above `transcription.polish.maxChars`, only the vocabulary stage runs.

### Environment variables

Environment variables override config file values:

| Variable | Effect |
|---|---|
| `GROQ_API_KEY` | Groq API key |
| `OPENAI_API_KEY` | OpenAI API key |
| `RECMP3_SERVER_TOKEN` | Token of your own `recmp3 serve --token-file` server (or `recmp3 config set-key server`) |
| `RECMP3_CONFIG_DIR` | Use this folder for `config.json` and `vocabulary.txt` instead of the platform default |
| `RECMP3_ENGINE_DIR` | Where `recmp3 engine install` puts the runtime and model (default `~/.local/share/recmp3/engine`) |
| `RECMP3_PROVIDER` | `groq` or `openai` |
| `RECMP3_MODEL` | Override transcription model |
| `RECMP3_SOURCE` | Default audio source |
| `RECMP3_FFMPEG_PATH` | Path to ffmpeg binary |
| `RECMP3_OUTDIR` | Default recordings output directory |
| `RECMP3_LANG` | Default language hint (e.g. `es`, `en`) |
| `RECMP3_WHISPER_BIN` | Path to a whisper.cpp binary (for `local-whisper`) |
| `RECMP3_WHISPER_MODEL` | Path to a GGML model file (for `local-whisper`) |
| `RECMP3_JSON` | `1` to always emit JSON envelopes |
| `RECMP3_YES` | `1` to skip all prompts |
| `RECMP3_QUIET` | `1` to suppress stderr chatter |
| `RECMP3_SKIP_CONSENT` | `1` to skip upload consent prompt |

## Providers

| Provider | Default model | Max file size | Upload |
|---|---|---|---|
| Own server (`recmp3 serve`) | `cohere-transcribe-2.0-nano` | 200 MB per request (`--max-mb`) | only to your own machine |
| Groq | `whisper-large-v3-turbo` | 25 MB | yes |
| OpenAI | `whisper-1` | 25 MB | yes |
| local-whisper | whisper.cpp GGML model | unlimited | **no (on-device)** |

Audio is captured as WAV 16kHz mono (~2 MB/min). The live path sends short phrases, so there is no file-size ceiling; the legacy whole-file path (`--legacy`) chunks recordings over the provider limit automatically. Groq's free tier allows about 100 requests per day per model, which the endpoint failover accounts for.

## Self-hosted engine

`recmp3 serve` turns any machine into a transcription server for itself or your other machines. It runs [Cohere Transcribe 2 Nano](https://huggingface.co/onnx-community/cohere-transcribe-2.0-nano-ONNX) (450M parameters, 14 languages, word timestamps) with transformers.js and ONNX Runtime: WebGPU on any GPU (Vulkan, Metal or D3D12), CUDA, or the CPU as a last resort. No Python, no CUDA toolkit for WebGPU.

On the machine you dictate on:

```bash
recmp3 engine install                               # one time: pinned runtime + model (~370 MB)
recmp3 config set provider.server.baseUrl local     # recmp3 starts the engine itself, quits it after 30 idle min
```

Or one GPU machine for all your others:

```bash
recmp3 engine install
recmp3 serve --host <private-ip>                    # http://<host>:8771/v1; add --token-file on a shared network
# on each client:
recmp3 config set provider.server.baseUrl http://<host>:8771/v1
recmp3 config set-key server                        # only if the server uses --token-file
recmp3 doctor --no-mic                              # checks the server and which engine it runs
```

recmp3 asks the server which engine it runs. With Cohere it sends no Whisper prompt, skips the Whisper hallucination filters, and asks for `transcript_mode=clean` (fillers and false starts removed; set `provider.server.mode verbatim` to keep them). A server that does not answer is skipped for 30 s and Groq/OpenAI take over; phrases that failed everywhere are retried once before the transcript is final.

The API follows OpenAI's `/v1/audio/transcriptions` (`json`, `text`, `verbose_json`, `timestamp_granularities[]=word`) plus `transcript_mode=clean|verbatim`, so other tools can use it too. `GET /health` reports the device and speed. `server/recmp3-serve.service` is a systemd unit.

By device, on an RTX 4050 Laptop (6 GB), same 60 phrases and 31 min of real Spanish dictation (see also [How fast and how accurate](#how-fast-and-how-accurate)):

| Engine | Median phrase | Speed on long audio |
|---|---|---|
| Cohere 2 Nano, WebGPU q4f16 | 246 ms | 51x real time |
| Cohere 2 Nano, CUDA q4f16 | 265 ms | 44x |
| Cohere 2 Nano, CPU q4 (12 cores) | 1.3 s | 6x |
| faster-whisper large-v3-turbo | 376 ms | 35x |
| faster-whisper large-v3 | 611 ms | 7x |

**Live:** previews come every 0.8 s, and when you pause the preview usually already holds the whole phrase, so it becomes the final text without a second request.

With a Cohere server, a file goes in pieces of up to 5 minutes cut at quiet points and gets no Whisper prompt (the model takes none; vocabulary is applied after). A 191 s file takes about 8 s end to end, against 24 s with large-v3. On silence it returns nothing, where Whisper writes «Gracias por ver el video».

**Idle GPUs:** a laptop GPU drops to its lowest clock between requests; the first phrase after a quiet minute can take a little longer. The systemd unit keeps the model out of swap (`MemorySwapMax=0`), which on a busy machine was worth 2-4 s on the first phrase.

On Linux with an NVIDIA card, Vulkan needs the driver's GL/Vulkan package (`libnvidia-gl-<version>`) and `libegl1`; recmp3 points Vulkan at the NVIDIA driver when it finds one, so WebGPU does not fall back to the CPU renderer.

## Roadmap

| Version | Theme | Status |
|---|---|---|
| v0.1.0 | Core TUI recorder + Groq/OpenAI transcription | ✅ shipped |
| v0.2.0 | Agent-native: `--json`, MCP server, local Whisper, keychain | ✅ shipped |
| v1.0.0 | Source auto-detection, graceful MCP shutdown, stable CLI + exit-code contract | ✅ shipped |
| v2.0.0 | Live phrase-by-phrase transcription, VAD, server/Groq failover, safe polish, `recover`, `calibrate`, `--system` | ✅ shipped |
| v2.1.0 | Own engine (`serve`, `engine`, `local`): Cohere Transcribe 2 on any GPU, live edit, half-second finals | ✅ shipped |
| next | Push-to-talk daemon with a global hotkey and paste at the cursor, gain reapplied from `calibrate`, English/Spanish TUI | planned |
| later | Speaker diarization, subtitles from word timestamps, plugin SDK for custom providers and templates | planned |

## Development

```bash
npm run dev           # Run with tsx (no build step)
npm run build         # Build to dist/
npm run typecheck     # TypeScript check
npm run lint          # Biome lint
npm test              # Run test suite (vitest)
npm run test:watch    # Watch mode
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full contribution guide.

## License

`recmp3-cli` is dual-licensed:

- **[AGPL-3.0](LICENSE)** — free for personal use and open source projects
- **[Commercial license](LICENSE-COMMERCIAL.md)** — required for proprietary/commercial use

Contact **eduardoa.borjas@gmail.com** to purchase a commercial license.
