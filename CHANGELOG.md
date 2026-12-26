# Changelog

All notable changes are documented here. This project follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/) and [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [2.1.0] — 2026-12-24

Your own engine. recmp3 runs Cohere Transcribe 2 Nano (open weights, Apache 2.0) on any GPU through WebGPU, on this machine or on one server for all your machines, and the live path was rebuilt around how fast it is. Audited by an independent model (Fable) before release.

### Added

- **`recmp3 serve`**: an OpenAI-compatible transcription server (`/v1/audio/transcriptions` with `json`, `text`, `verbose_json`, word timestamps and `transcript_mode`) over transformers.js 4.4.0-next.2 and ONNX Runtime. WebGPU first, then CUDA, then the CPU, with `webgpu/q4` tried for GPUs without f16. Optional bearer token (`--token-file`), upload and duration limits, `--idle-exit`, `GET /health`. A generic systemd unit is in `server/`.
- **`recmp3 engine install | status | bench`**: the runtime and model install apart from the CLI (about 370 MB), pinned to the tested version.
- **`provider.server.baseUrl local`**: recmp3 starts the engine on this machine on first use (4.5 s cold, then 0.35 s per command) and the engine quits after 30 idle minutes.
- **Edit the transcript while recording**: press `e` (or Tab) during a live recording to fix words in place. Arrows move, Backspace and Ctrl+W delete, typing inserts, Esc returns to listening, Enter saves. New phrases keep appending at the end. The edited text is what gets polished, copied and saved; the raw transcript stays as `.raw.txt`. One-word fixes to names and terms are learned into `vocabulary.txt`.
- `recmp3 config set-key server`, `provider.server.engine` (`auto` asks the server) and `provider.server.mode` (`clean` by default).
- `scripts/simulate-live.ts` plays a recording into a live session with no microphone and reports preview rate, phrase-end-to-final and Enter-to-text.

### Changed

- **Live, on a Cohere server**: previews every 0.8 s; a preview fires when you pause, and if the phrase closes with no new speech that preview is its final. Simulated on 60 s of real dictation: phrase end → final 1.79 s → 0.49 s (median), Enter → text 882 → 291 ms.
- Measured on an RTX 4050 Laptop against the faster-whisper large-v3 server it replaces: 2.5x faster per phrase (246 vs 611 ms), 7x on long audio (51x vs 7x real time); a 191 s file in 8 s instead of 24 s. On silence it returns nothing where Whisper wrote «Gracias por ver el video».
- Whole files go to a Cohere server in pieces of up to 5 minutes cut at quiet points, with no local VAD pass.
- The client probes the server at start, sends Cohere no Whisper prompt and skips the Whisper hallucination filters, gives it a 4 s timeout, parks a failing server for 30 s and retries phrases that failed everywhere once at the end.
- The plain text is copied before the LLM polish finishes, and the polished text replaces it.
- Commands load on first use: start-up 1.06 s → 0.09 s.
- `record --duration`, `--json` and the `recmp3_record` MCP tool use your own server first, like the live flow.
- `doctor` checks your own server and does not fail on a missing cloud key when that server answers.
- The server's default model is now `cohere-transcribe-2.0-nano`.

### Fixed

- A request timeout could be a fraction, which Node refuses: every request on a long piece failed.
- A preview that came back after its phrase closed showed stale gray text; the gray text also blinked out between a phrase closing and its final.
- «satura» almost never lit up: it looked at 30 ms RMS. It now counts samples at full scale.
- On near-silence the decoder could loop («tú eres tú eres…») up to the token limit; tokens are capped per window and loops collapsed.
- A config file with one invalid field was replaced entirely by defaults; now only that field is dropped, with a warning.
- `engine bench` with no files printed `NaNx`; `engine status` said installed for any runtime version.
- `RECMP3_CONFIG_DIR` moves the config folder on every platform (tests no longer assume Linux paths).

## [2.0.0] — 2026-12-17

Live transcription. `recmp3` now transcribes while you speak and has the text in your clipboard about a second after you stop. Plan and measurements: [`docs/PLAN-v2.md`](docs/PLAN-v2.md).

### Added

- **Live path** (default for `recmp3` / `recmp3 record`): one ffmpeg PCM stream, Silero v5 voice activity detection in pure TypeScript (energy VAD fallback), phrase policy with pause-aware cuts, parallel transcription with a vocabulary-and-context prompt, cleanup filters for Whisper hallucinations on silence.
- **Endpoint failover**: self-hosted faster-whisper server (`provider.server`, see `docs/homelab-server.md`), then Groq `whisper-large-v3` and `-turbo` as independent quotas, then OpenAI; an endpoint whose quota is exhausted is parked.
- **TUI**: scrolling waveform coloured by speech, level meter with clipping and no-audio warnings, live text with the pending phrase dimmed, real terminal width with a narrow layout.
- **`recmp3 transcribe last | <name> | <path>`** works from any directory, copies by default and keeps the previous transcript as `.prev.*`.
- **`recmp3 recover [--dry-run] [--last N]`** (and the `recmp3_recover` MCP tool): transcribes recordings with no transcript or a leftover `.partial.txt`, repairing a stale WAV header, keeping partial text on failure.
- **`recmp3 calibrate`**: set one Pulse/PipeWire source's volume so speech peaks near -6 dBFS; stores `audio.calibration[source]`. Report only on macOS and Windows.
- **Mic check in `recmp3 doctor`**: 3 s sample with noise floor, clipping and peak, and a fix suggestion above 0.5 % clipping or -35 dBFS floor. `--no-mic` skips it.
- **`--system`** records the monitor of the current default output (replaces hard-coded `recwatch` sinks).
- **Vocabulary file** `vocabulary.txt` with `Term: mishearing, other` lines.
- **Safe polish**: deterministic vocabulary stage plus an LLM stage behind a diff-level guard; raw text always saved as `.raw.txt`. `--raw` skips it.
- **Durability**: the WAV header is refreshed every 2 s; the running transcript is journaled to `<name>.partial.txt`.

### Fixed

- A 6 s recording held about 1 s of audio: ffmpeg's default Pulse fragment delayed the first PCM by about 5 s. The live path now uses `-fragment_size 2048` and the timer matches wall-clock.
- The TUI box rendered 40 columns wide in pseudo-terminals reporting no width, and the header overlapped.
- The badge said COPIADO even with `--no-copy` or no text; it now says COPIADO, LISTO or "sin voz detectada".
- A project's dotenv file in the current directory is no longer loaded by the installed CLI (only with `RECMP3_DEV=1`).

### Security

- Dependencies upgraded so `npm audit` reports 0 vulnerabilities: `@modelcontextprotocol/sdk` 1.32, `zod` 4.6 and `vitest` 4.1.12 (plus transitive fixes).

### Unchanged

- `--legacy`, headless (`--duration`, `--no-tui`), `--json`, the MCP server and exit codes behave as in 1.0.0.

## [1.0.0] — 2026-06-03

First stable release. The agent-native, local-first feature set introduced across 0.x is now considered complete and the CLI surface and exit-code contract are stable.

### Added

- **Source auto-detection** — `recmp3 record --source auto` (and `RECMP3_SOURCE=auto`) picks the best physical microphone, skipping the generic `default` alias and `.monitor` (system-audio loopback) sources.
- `recmp3 sources` now marks the auto-detected microphone as `(recommended)` and reports it in the JSON envelope as `recommended`.
- `--source <id>` flag on `recmp3 record` (and a `source` argument on the `recmp3_record` MCP tool) to select a capture device explicitly.

### Changed

- The MCP server (`recmp3 mcp`) now shuts down gracefully on `SIGTERM`/`SIGINT` and on host disconnect (stdin EOF), closing the transport cleanly instead of being killed by the signal.

### Tested

- Expanded the unit suite to 84 tests, including the new source auto-detection logic, the `redactKey` secret-masking, the public error→exit-code contract, the `AgentContext` runtime, and the prompt templates. Added `@vitest/coverage-v8` for coverage reporting.

## [0.2.0] — 2026-06-02

### Added

- **Agent-native layer** — every command works fully non-interactively for AI agents and scripts:
  - Global `--json` flag (and `RECMP3_JSON=1`) emits a stable, versioned JSON envelope on stdout.
  - Global `--yes` (and `RECMP3_YES=1`) skips all prompts; global `--quiet` and `--no-color`.
  - Documented, deterministic POSIX exit-code contract (0/1/2/3/4/5/6/7/130).
  - `stdin`/`stdout` composability: `transcribe -` reads audio from stdin, `prompt -` reads text from stdin.
- `recmp3 manifest` — discoverable command/tool manifest (`--json` for machine form).
- `recmp3 mcp` — Model Context Protocol server over stdio exposing `recmp3_*` tools.
- Headless recording — `recmp3 record --duration <s>` / `--no-tui` capture without the Ink TUI.
- Non-interactive `recmp3 config init` (flag-driven) and new `recmp3 config set-key` (OS keychain).
- **Local Whisper backend** — `--provider local-whisper` runs a whisper.cpp binary with no upload.
- **OS keychain key storage** via `keytar` (env vars still take precedence; graceful fallback).
- Expanded vitest + msw test suite; CI now runs tests on an OS matrix (Linux/macOS/Windows × Node 20/22).
- `release.yml` workflow to publish to npm on `v*` tags; `docs/AGENTS.md` agent-integration guide.

### Fixed

- `package.json` license corrected from `MIT` to `AGPL-3.0-or-later` to match the LICENSE file.
- Added `.gitattributes` (`* text=auto eol=lf`) and `biome.json` `lineEnding: lf` to fix Windows CI (CRLF/LF mismatch caused Biome format check to fail on all Windows matrix jobs).

### Changed

- `getApiKey` and provider construction are now async (keychain-aware). Internal only; CLI behavior unchanged.

## [0.1.0] — 2026-05-10

### Added

- `recmp3 record` — capture audio from terminal with Ink TUI (pause/resume/cancel controls)
- `recmp3 transcribe <file>` — transcribe an existing audio file; output to stdout (pipeable)
- `recmp3 prompt <file>` — apply a developer template to a transcript or text file (no network call)
- `recmp3 sources` — list available audio input devices; `--json` flag for machine-readable output
- `recmp3 doctor` — 8-check system diagnostic (Node, platform, ffmpeg, audio backend, config, API key, provider connectivity, recordings dir)
- `recmp3 config` — interactive setup wizard + `set`, `show`, `path` subcommands
- 7 output templates: `claude-code`, `prd`, `bug`, `meeting-notes`, `todo`, `commit-message`, `raw`
- Groq `whisper-large-v3-turbo` as primary transcription provider (free tier supported)
- OpenAI `whisper-1` as fallback provider
- Cross-platform audio capture: Linux (PulseAudio/PipeWire via ffmpeg), macOS (AVFoundation), Windows (DirectShow)
- Automatic chunking for recordings exceeding 25 MB provider limit (~25 min at 16kHz mono)
- Per-platform config file location (`~/.config/recmp3/` on Linux, etc.)
- Full environment variable override for all config values
