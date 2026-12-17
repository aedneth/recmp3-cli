"""OpenAI-compatible Whisper transcription server (faster-whisper / CTranslate2).

Endpoints: POST /v1/audio/transcriptions, GET /v1/models, GET /health.
Models stay loaded in VRAM for the life of the process. All GPU work is
serialized; when more than MAX_QUEUE requests are waiting it answers 503.

Env: WHISPER_HOST (default 127.0.0.1), WHISPER_PORT (8770),
     WHISPER_COMPUTE (int8_float16), WHISPER_MAX_QUEUE (8),
     WHISPER_MODELS (comma list of HF repo ids).
"""
import asyncio
import os
import tempfile
import time

import uvicorn
from fastapi import FastAPI, File, Form, UploadFile
from fastapi.responses import JSONResponse, PlainTextResponse
from faster_whisper import WhisperModel
from faster_whisper.tokenizer import _LANGUAGE_CODES
from starlette.concurrency import run_in_threadpool

COMPUTE = os.environ.get("WHISPER_COMPUTE", "int8_float16")
MAX_QUEUE = int(os.environ.get("WHISPER_MAX_QUEUE", "8"))
MODEL_IDS = os.environ.get(
    "WHISPER_MODELS",
    "deepdml/faster-whisper-large-v3-turbo-ct2,Systran/faster-whisper-large-v3",
).split(",")
ALIASES = {
    "large-v3-turbo": "deepdml/faster-whisper-large-v3-turbo-ct2",
    "turbo": "deepdml/faster-whisper-large-v3-turbo-ct2",
    "large-v3": "Systran/faster-whisper-large-v3",
    "whisper-1": "Systran/faster-whisper-large-v3",
}
FALLBACK_TEMPS = [0.0, 0.2, 0.4, 0.6, 0.8, 1.0]

app = FastAPI(title="whisper-server")
models: dict = {}
gpu_lock = asyncio.Lock()
pending = 0


def bad(msg: str, status: int = 400):
    return JSONResponse(
        {"error": {"message": msg, "type": "invalid_request_error"}}, status_code=status
    )


@app.on_event("startup")
def load_models():
    import numpy as np

    for mid in MODEL_IDS:
        t = time.time()
        m = WhisperModel(mid, device="cuda", compute_type=COMPUTE)
        list(m.transcribe(np.zeros(16000, dtype="float32"), language="es")[0])  # warm-up
        models[mid] = m
        print(f"loaded {mid} ({COMPUTE}) in {time.time() - t:.1f}s", flush=True)


@app.get("/health")
def health():
    return {"status": "ok", "models": list(models), "pending": pending}


@app.get("/v1/models")
def list_models():
    return {
        "object": "list",
        "data": [{"id": k, "object": "model", "owned_by": "local"} for k in models]
        + [{"id": a, "object": "model", "owned_by": "alias:" + t} for a, t in ALIASES.items()],
    }


def _run(path, model, language, prompt, temps, words):
    segs, info = model.transcribe(
        path,
        language=language,
        initial_prompt=prompt or None,
        temperature=temps,
        beam_size=5,
        vad_filter=False,
        word_timestamps=words,
    )
    out = []
    for i, s in enumerate(segs):
        d = {
            "id": i,
            "seek": s.seek,
            "start": round(s.start, 3),
            "end": round(s.end, 3),
            "text": s.text,
            "tokens": s.tokens,
            "temperature": s.temperature,
            "avg_logprob": s.avg_logprob,
            "compression_ratio": s.compression_ratio,
            "no_speech_prob": s.no_speech_prob,
        }
        if words and s.words:
            d["words"] = [
                {"word": w.word, "start": round(w.start, 3), "end": round(w.end, 3)}
                for w in s.words
            ]
        out.append(d)
    return out, info


@app.post("/v1/audio/transcriptions")
async def transcribe(
    file: UploadFile = File(...),
    model: str = Form("large-v3"),
    language: str | None = Form(None),
    prompt: str | None = Form(None),
    response_format: str = Form("json"),
    temperature: str = Form("0"),
    timestamp_granularities: list[str] | None = Form(None, alias="timestamp_granularities[]"),
):
    global pending
    mid = ALIASES.get(model, model)
    if mid not in models:
        return bad(f"unknown model '{model}'; available: {list(models) + list(ALIASES)}")
    if response_format not in ("json", "text", "verbose_json"):
        return bad("response_format must be json, text or verbose_json")
    lang = (language or "").strip().lower() or None
    if lang and lang not in _LANGUAGE_CODES:
        return bad(f"unsupported language '{language}'")
    try:
        t = float(temperature)
    except ValueError:
        return bad("temperature must be a number")
    if not 0.0 <= t <= 1.0:
        return bad("temperature must be between 0 and 1")
    data = await file.read()
    if not data:
        return bad("empty file")
    if pending >= MAX_QUEUE:
        return JSONResponse(
            {"error": {"message": "GPU queue full", "type": "server_busy"}},
            status_code=503,
            headers={"Retry-After": "5"},
        )
    pending += 1
    try:
        suffix = os.path.splitext(file.filename or "")[1] or ".wav"
        with tempfile.NamedTemporaryFile(suffix=suffix, dir="/dev/shm") as tf:
            tf.write(data)
            tf.flush()
            words = "word" in (timestamp_granularities or [])
            temps = FALLBACK_TEMPS if t == 0.0 else [t]
            async with gpu_lock:
                try:
                    segs, info = await run_in_threadpool(
                        _run, tf.name, models[mid], lang, prompt, temps, words
                    )
                except Exception as e:  # undecodable audio etc.
                    return bad(f"could not transcribe audio: {e}")
    finally:
        pending -= 1
    text = "".join(s["text"] for s in segs).strip()
    if response_format == "text":
        return PlainTextResponse(text)
    if response_format == "json":
        return {"text": text}
    return {
        "task": "transcribe",
        "language": info.language,
        "duration": round(info.duration, 3),
        "text": text,
        "segments": segs,
    }


if __name__ == "__main__":
    uvicorn.run(
        app,
        host=os.environ.get("WHISPER_HOST", "127.0.0.1"),
        port=int(os.environ.get("WHISPER_PORT", "8770")),
        log_level="info",
    )
