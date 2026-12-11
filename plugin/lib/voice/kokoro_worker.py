#!/usr/bin/env python3
"""Persistent JSON-lines TTS worker for Kokoro ONNX.

Protocol (one JSON object per line):
  stdout first line: {"ready": true, ...} or {"ready": false, "error": "..."}
  stdin request:     {"id": N, "text": "...", "voice": "af_heart", "speed": 1.0, "out": "/path.wav"}
  stdout response:   {"id": N, "ok": true, "out": "...", "sampleRate": 24000} or {"id": N, "ok": false, "error": "..."}
                     ("gpuFailed": true is added when the GPU, not the text, was the problem)
  stdin quit:        {"id": 0, "cmd": "quit"}

With --gpu DIR the audio decoder runs on the Apple GPU (see kokoro_gpu.py) and two requests are
worked on at once, so one sentence's CPU work overlaps another's GPU work. If the GPU cannot be
used the worker says so in its ready message and runs on the CPU.
"""

import argparse
import json
import os
import sys
import threading
from concurrent.futures import ThreadPoolExecutor

EMIT_LOCK = threading.Lock()


def emit(obj):
    with EMIT_LOCK:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()


def package_versions():
    versions = {}
    try:
        from importlib import metadata
    except Exception:  # pragma: no cover - very old Python
        return versions
    for name in ("kokoro-onnx", "onnxruntime", "soundfile", "mlx"):
        try:
            versions[name] = metadata.version(name)
        except Exception:
            pass
    return versions


def load_kokoro(model_path, voices_path, threads):
    """Build Kokoro on a CPU-only onnxruntime session with an explicit thread count.

    Falls back to the library's default constructor when from_session is missing or the
    custom session cannot be created (a missing model file is reported, not retried).
    """
    from kokoro_onnx import Kokoro

    if not os.path.isfile(model_path):
        raise FileNotFoundError(f"Kokoro model file not found: {model_path}")

    from_session = getattr(Kokoro, "from_session", None)
    if from_session is not None:
        try:
            import onnxruntime as ort

            so = ort.SessionOptions()
            if threads > 0:
                so.intra_op_num_threads = threads
            session = ort.InferenceSession(
                model_path, sess_options=so, providers=["CPUExecutionProvider"]
            )
            return from_session(session, voices_path), "session"
        except FileNotFoundError:
            raise
        except Exception as exc:  # fall back to the default constructor
            sys.stderr.write(f"kokoro_worker: custom session failed ({exc}); using defaults\n")
            sys.stderr.flush()
    return Kokoro(model_path, voices_path), "default"


def load_gpu_kokoro(model_path, voices_path, bundle_dir, threads):
    """Build Kokoro on the GPU session and speak once, so the GPU kernels are compiled."""
    sys.dont_write_bytecode = True  # keep the installed plugin folder clean
    from kokoro_gpu import GpuSession
    from kokoro_onnx import Kokoro

    kokoro = Kokoro.from_session(GpuSession(model_path, bundle_dir, threads), voices_path)
    kokoro.create("Getting the narration ready.", voice="af_heart", speed=1.0, lang="en-us")
    return kokoro


def speak(kokoro, sf, req):
    """Synthesize one request and report it. Never raises."""
    req_id = req.get("id")
    try:
        voice = req.get("voice") or "af_heart"
        speed = float(req.get("speed", 1.0))
        samples, sample_rate = kokoro.create(req["text"], voice=voice, speed=speed, lang="en-us")
        sf.write(req["out"], samples, sample_rate, subtype="PCM_16")
        emit({"id": req_id, "ok": True, "out": req["out"], "sampleRate": int(sample_rate)})
    except Exception as exc:
        failure = {"id": req_id, "ok": False, "error": str(exc)}
        if type(exc).__name__ == "GpuError":
            failure["gpuFailed"] = True
        emit(failure)


def main():
    parser = argparse.ArgumentParser(description="Persistent Kokoro TTS worker")
    parser.add_argument("--model", required=True, help="Path to kokoro-v1.0.onnx")
    parser.add_argument("--voices", required=True, help="Path to voices-v1.0.bin")
    parser.add_argument(
        "--threads",
        type=int,
        default=0,
        help="onnxruntime intra-op threads (0 = library default)",
    )
    parser.add_argument("--gpu", help="Folder written by kokoro_gpu.py build (Apple Silicon)")
    args = parser.parse_args()
    threads = max(0, int(args.threads or 0))

    try:
        import soundfile as sf

        device, gpu_error, kokoro = "cpu", None, None
        if args.gpu:
            try:
                kokoro = load_gpu_kokoro(args.model, args.voices, args.gpu, threads)
                device, loader = "gpu", "gpu"
            except Exception as exc:
                gpu_error = f"{type(exc).__name__}: {exc}"
                sys.stderr.write(f"kokoro_worker: GPU unavailable ({gpu_error}); using the CPU\n")
                sys.stderr.flush()
        if kokoro is None:
            kokoro, loader = load_kokoro(args.model, args.voices, threads)
        voices = list(kokoro.get_voices()) if hasattr(kokoro, "get_voices") else []
        emit(
            {
                "ready": True,
                "voices": voices,
                "threads": threads,
                "loader": loader,
                "device": device,
                **({"gpuError": gpu_error} if gpu_error else {}),
                "pid": os.getpid(),
                "versions": package_versions(),
            }
        )
    except Exception as exc:
        emit({"ready": False, "error": str(exc)})
        sys.exit(1)

    with ThreadPoolExecutor(max_workers=2 if device == "gpu" else 1) as pool:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
            except ValueError as exc:
                emit({"id": None, "ok": False, "error": str(exc)})
                continue
            if req.get("cmd") == "quit":
                emit({"id": req.get("id"), "ok": True, "quit": True})
                break
            pool.submit(speak, kokoro, sf, req)


if __name__ == "__main__":
    main()
