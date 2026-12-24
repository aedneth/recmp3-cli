# Self-hosted Whisper server (legacy)

> Since 2.1.0 the recommended server is `recmp3 serve` (Cohere Transcribe 2 Nano over WebGPU): 2.5x faster per phrase and 7x on long audio on the same RTX 4050, no Python. See the README, "Self-hosted engine". This faster-whisper server still works with recmp3, which detects it and keeps the Whisper prompt and filters for it.

Self-hosted, OpenAI-compatible transcription on any GPU machine you control (the numbers
below were measured on an RTX 4050 Laptop, 6 GB VRAM, referred to here as `gpu-box`). No cost,
no cloud rate limits. Bind it to a private network interface (for example a VPN such as
Tailscale or WireGuard) rather than a public one.

- Endpoint: `http://<server-ip>:8770/v1` (no auth; private network only)
- Models (both int8_float16, loaded at boot, never unloaded):
  - `deepdml/faster-whisper-large-v3-turbo-ct2` (alias `large-v3-turbo`, `turbo`)
  - `Systran/faster-whisper-large-v3` (aliases `large-v3`, `whisper-1`)
- Code: `server/whisper_server.py` (FastAPI + faster-whisper), unit: `server/whisper-server.service`.

## API

- `POST /v1/audio/transcriptions` multipart: `file`, `model`, `language`, `prompt`,
  `temperature` (0 to 1; 0 enables the standard fallback ladder), `response_format`
  (`json`, `text`, `verbose_json`), optional `timestamp_granularities[]=word`.
- `verbose_json` returns `language`, `duration`, `text` and `segments[]` with `start`, `end`,
  `text`, `avg_logprob`, `no_speech_prob`, `compression_ratio`, `tokens`, `temperature`.
- Fixed server side: `beam_size=5`, `vad_filter=False` (the client does its own VAD).
- 400 on bad input (unknown model, bad language/format/temperature, empty or undecodable file).
- 503 with `Retry-After: 5` when more than 8 requests are queued (GPU work is serialized).
- `GET /health`, `GET /v1/models`.

## Measured (40 s Spanish clip, warm)

| Model | 1 request | 3 concurrent (finish times) |
|-|-|-|
| large-v3-turbo | 1.7 to 2.2 s | 3.4 / 4.5 / 5.5 s |
| large-v3 | 2.5 to 3.2 s | 3.3 / 4.9 / 6.6 s |

GPU memory with both models loaded: about 2.5 GB idle, 2.8 GB peak under load.
Host RAM: the process holds about 3.7 GB RSS (the test machine has 7 GB plus 11 GB swap).
The first request after a restart is slower (CUDA warm-up, up to 18 s on large-v3).
Cold start (service restart, models cached) takes about 1 minute; first boot also downloads 4.4 GB.

## Install (what was done)

On `gpu-box` as an unprivileged user (`ubuntu` here), no system packages, nothing outside these paths:

```bash
mkdir -p ~/whisper-server && cd ~/whisper-server
python3 -m venv --without-pip venv                      # python3-venv is not installed
curl -sS https://bootstrap.pypa.io/get-pip.py | ./venv/bin/python
./venv/bin/pip install faster-whisper fastapi "uvicorn[standard]" python-multipart \
  nvidia-cublas-cu12 "nvidia-cudnn-cu12==9.*" "av>=16,<17"
```

`av` must stay below 17: av 19 breaks faster-whisper 1.2.1 (`open() ... metadata_errors`).
CUDA 12 libraries come from the pip wheels; the unit puts them on `LD_LIBRARY_PATH`.

```bash
scp server/whisper_server.py ubuntu@gpu-box:~/whisper-server/
scp server/whisper-server.service ubuntu@gpu-box:/tmp/
ssh ubuntu@gpu-box 'sudo install -m 644 /tmp/whisper-server.service /etc/systemd/system/ \
  && sudo systemctl daemon-reload && sudo systemctl enable --now whisper-server'
```

Edit `WHISPER_HOST` in the unit to the private IP of the interface you want to serve on
(for example your VPN address); the default in `whisper_server.py` is `127.0.0.1`. If no
firewall runs on the machine, the bind address is the access control. Restart=on-failure also
covers the case where the VPN is not up yet at boot. Also adjust the `python3.14` part of
`LD_LIBRARY_PATH` to the Python version of your venv.

## Operate

```bash
ssh ubuntu@gpu-box 'sudo systemctl restart whisper-server'
ssh ubuntu@gpu-box 'systemctl status whisper-server; journalctl -u whisper-server -f'
curl http://<server-ip>:8770/health
```

Tests from your workstation (use a clip under `~/.cache/recmp3-dev/`, not `/tmp`):

```bash
curl http://<server-ip>:8770/v1/audio/transcriptions -F file=@clip.wav \
  -F model=Systran/faster-whisper-large-v3 -F language=es -F response_format=verbose_json \
  -F "prompt=Acme Cloud, Nimbus"
```

## Update or change models

Edit `WHISPER_MODELS` (comma list of Hugging Face CTranslate2 repos) with a drop-in:
`sudo systemctl edit whisper-server`, add `[Service]` and `Environment=WHISPER_MODELS=...`,
then restart. Add an alias in `ALIASES` in `whisper_server.py` if you want a short name.
Keep total VRAM under about 5 GB (both models together use 2.5 GB idle here).
Update the libraries with `./venv/bin/pip install -U faster-whisper` and keep `av<17`.
Models cache in `~/.cache/huggingface` on the server.

## Point recmp3 at it

In the recmp3 config:

```json
"provider": {
  "server": {
    "baseUrl": "http://<server-ip>:8770/v1",
    "model": "Systran/faster-whisper-large-v3"
  }
}
```

Use `deepdml/faster-whisper-large-v3-turbo-ct2` for about 1.5x less latency. Turbo is
reported to hallucinate somewhat more on noisy or silent audio, so keep client-side VAD and
filter segments with high `no_speech_prob` or `compression_ratio`.

## Uninstall

```bash
ssh ubuntu@gpu-box 'sudo systemctl disable --now whisper-server \
  && sudo rm /etc/systemd/system/whisper-server.service && sudo systemctl daemon-reload \
  && rm -rf ~/whisper-server ~/.cache/huggingface'
```

## Risks

- Private-network only, no auth: anyone who can reach the bind address can use the GPU.
- 3.7 GB of host RAM is held by the process; the machine may also run other services.
- The GPU is shared with whatever else runs there; one long file blocks the queue.
