#!/usr/bin/env python3
"""Listen for a LiveKit wakeword model on a selected local microphone."""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

import numpy as np
import sounddevice as sd
from livekit.wakeword import WakeWordModel


DEFAULT_MODEL = (
    Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local"))
    / "Sayu"
    / "wakeword-test"
    / "hey_livekit.onnx"
)
DEFAULT_LOG = (
    Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local"))
    / "Sayu"
    / "wakeword-test"
    / "detections.jsonl"
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, default=DEFAULT_MODEL)
    parser.add_argument("--mic-index", type=int, default=24)
    parser.add_argument("--threshold", type=float, default=0.5)
    parser.add_argument("--debounce", type=float, default=1.5)
    parser.add_argument("--log", type=Path, default=DEFAULT_LOG)
    parser.add_argument("--list-devices", action="store_true")
    args = parser.parse_args()

    if args.list_devices:
        print(sd.query_devices())
        return 0
    if not args.model.is_file():
        print(f"Wakeword model not found: {args.model}", file=sys.stderr)
        return 2
    if not 0.0 <= args.threshold <= 1.0:
        parser.error("--threshold must be between 0 and 1")
    if args.debounce < 0:
        parser.error("--debounce cannot be negative")

    try:
        device = sd.query_devices(args.mic_index, "input")
    except Exception as exc:
        print(f"Could not query input device {args.mic_index}: {exc}", file=sys.stderr)
        return 2

    sample_rate = int(round(float(device["default_samplerate"])))
    frame_size = max(1, int(round(sample_rate * 0.08)))
    model = WakeWordModel(models=[args.model], sample_rate=sample_rate)
    args.log.parent.mkdir(parents=True, exist_ok=True)

    print(f"Model: {args.model}", flush=True)
    print(f"Input: {device['name']} (device {args.mic_index}, {sample_rate} Hz)", flush=True)
    print(f"Threshold: {args.threshold:.2f}", flush=True)
    phrase = {
        "hey_livekit": "Hey LiveKit",
        "hey_jarvis": "Hey Jarvis",
    }.get(args.model.stem.lower(), args.model.stem.replace("_", " "))
    print(f"Listening locally. Say '{phrase}'; press Ctrl+C to stop.", flush=True)

    last_detection = 0.0
    started = time.monotonic()
    report_started = started
    score_peak = 0.0
    square_sum = 0.0
    sample_count = 0
    try:
        with args.log.open("a", encoding="utf-8") as log:
            with sd.InputStream(
                device=args.mic_index,
                samplerate=sample_rate,
                channels=1,
                dtype="int16",
                blocksize=frame_size,
            ) as stream:
                while True:
                    audio, overflowed = stream.read(frame_size)
                    if overflowed:
                        print("Audio input overflow; one frame may have been lost.", file=sys.stderr)
                    samples = np.asarray(audio[:, 0], dtype=np.int16)
                    scores = model.predict(samples)
                    score = max(scores.values(), default=0.0)
                    now = time.monotonic()
                    score_peak = max(score_peak, score)
                    normalized = samples.astype(np.float32) / 32768.0
                    square_sum += float(np.dot(normalized, normalized))
                    sample_count += len(samples)
                    if score >= args.threshold and now - last_detection >= args.debounce:
                        last_detection = now
                        event = {
                            "model": args.model.stem,
                            "score": round(float(score), 5),
                            "elapsedSeconds": round(now - started, 3),
                            "timestamp": time.time(),
                        }
                        print(f"DETECTED {args.model.stem}: score={score:.3f}", flush=True)
                        log.write(json.dumps(event) + "\n")
                        log.flush()
                        model.reset()
                    if now - report_started >= 1.0:
                        rms = (square_sum / max(sample_count, 1)) ** 0.5
                        dbfs = 20.0 * np.log10(max(rms, 1e-8))
                        print(
                            f"Audio level: {dbfs:.1f} dBFS | peak wake score: {score_peak:.3f}",
                            flush=True,
                        )
                        report_started = now
                        score_peak = 0.0
                        square_sum = 0.0
                        sample_count = 0
    except KeyboardInterrupt:
        print("\nStopped.", flush=True)
    except Exception as exc:
        print(f"Wakeword microphone test failed: {exc}", file=sys.stderr)
        return 1

    print(f"Detection log: {args.log}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
