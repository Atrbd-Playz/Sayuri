#!/usr/bin/env python3
"""Interactive real-speech wake test through the Virtual Mic.

Run, press Enter when ready for each prompt, then speak exactly once.
The script records for 3.5 seconds and reports whether sherpa-onnx detected
a wake phrase.

Example:
  .\\.venv\\Scripts\\python.exe agent\\wake_real_test.py --mic-index 24
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np
import sherpa_onnx
import sounddevice as sd
import soundfile as sf


REPO_ROOT = Path(__file__).resolve().parent.parent
MODEL_DIR = (
    REPO_ROOT
    / "agent"
    / "wake"
    / "sherpa-kws"
    / "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01"
)
# Q2's recorded evidence: `q2_piper_vmicro_bench.txt` names this file and
# reports `HEY SAY REE`, and `wake_real_test.jsonl` reports the same tokens.
# Pointing here is what reproduces those numbers.
#
# This is *not* the app's file: `wake.rs::KEYWORDS_FILE` loads
# `keywords_actual_voice.txt`, the 2026-11-20 runtime selection. The two differ
# on purpose -- the benches measure what they measured, and a re-run against the
# other file would produce a number the recorded evidence does not describe.
# See `docs/phase-1-pre-flight.md`, "The two keyword files".
KEYWORDS = REPO_ROOT / "agent" / "wake" / "keywords_sayuri.txt"
SAMPLE_PATH = Path(r"C:\Users\Abdur Rahman Toha\Music\Sample\Untitled.wav")
OUT_PATH = REPO_ROOT / "agent" / "wake_real_test.jsonl"

CASES = [
    ("positive", "Hey Sayuri"),
    ("positive", "Hey Sayuri"),
    ("positive", "OK Sayuri"),
    ("positive", "Hey Sayuri, what's the weather"),
    ("negative", "Hey Sayu"),
    ("negative", "Hey Siri"),
    ("negative", "The quick brown fox jumps over the lazy dog"),
]


def build_spotter() -> sherpa_onnx.KeywordSpotter:
    return sherpa_onnx.KeywordSpotter(
        tokens=str(MODEL_DIR / "tokens.txt"),
        encoder=str(MODEL_DIR / "encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"),
        decoder=str(MODEL_DIR / "decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"),
        joiner=str(MODEL_DIR / "joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx"),
        keywords_file=str(KEYWORDS),
        keywords_score=2.0,
        keywords_threshold=0.05,
        num_threads=2,
        sample_rate=16000,
        num_trailing_blanks=1,
    )


def record(mic_index: int, seconds: float) -> np.ndarray:
    device = sd.query_devices(mic_index, "input")
    native_rate = int(round(float(device["default_samplerate"])))
    frames = int(seconds * native_rate)
    data = sd.rec(
        frames,
        samplerate=native_rate,
        channels=1,
        dtype="float32",
        device=mic_index,
    )
    sd.wait()
    captured = data[:, 0]
    if native_rate == 16000:
        return normalize(captured)

    output_length = int(round(len(captured) * 16000.0 / native_rate))
    if output_length < 2:
        return captured
    positions = np.linspace(0, len(captured) - 1, output_length)
    resampled = np.interp(positions, np.arange(len(captured)), captured).astype(np.float32)
    peak = float(np.max(np.abs(resampled)) + 1e-12)
    return (resampled / peak * 0.7).astype(np.float32)


def normalize(audio: np.ndarray) -> np.ndarray:
    peak = float(np.max(np.abs(audio)) + 1e-12)
    return (audio / peak * 0.7).astype(np.float32)


def read_sample(path: Path) -> np.ndarray:
    audio, sample_rate = sf.read(path, dtype="float32", always_2d=False)
    if audio.ndim > 1:
        audio = audio[:, 0]
    if sample_rate != 16000:
        output_length = int(round(len(audio) * 16000.0 / sample_rate))
        positions = np.linspace(0, len(audio) - 1, output_length)
        audio = np.interp(positions, np.arange(len(audio)), audio).astype(np.float32)
    return normalize(audio)


def detect(spotter: sherpa_onnx.KeywordSpotter, audio: np.ndarray) -> tuple[str | None, float]:
    stream = spotter.create_stream()
    started = time.perf_counter()
    audio = normalize(audio)
    chunk = 320
    for offset in range(0, len(audio), chunk):
        block = audio[offset : offset + chunk]
        stream.accept_waveform(16000, block)
        while spotter.is_ready(stream):
            spotter.decode_stream(stream)
        keyword = spotter.get_result(stream)
        if keyword:
            elapsed = time.perf_counter() - started
            return keyword, elapsed
    return None, time.perf_counter() - started


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--mic-index", type=int, default=24)
    parser.add_argument("--seconds", type=float, default=3.5)
    parser.add_argument("--sample", type=Path, default=SAMPLE_PATH)
    parser.add_argument("--sample-only", action="store_true")
    args = parser.parse_args()

    try:
        info = sd.query_devices(args.mic_index, "input")
    except Exception as exc:
        print(f"Could not open input device {args.mic_index}: {exc}", file=sys.stderr)
        return 2

    print("=" * 72)
    print("REAL-SPEECH WAKE TEST")
    print(f"Input: {info['name']} (device {args.mic_index})")
    print(f"Record duration: {args.seconds:.1f} seconds")
    print("Speak once, at normal room volume, immediately after Recording...")
    print("=" * 72)

    spotter = build_spotter()

    if args.sample_only:
        if not args.sample.exists():
            print(f"Sample does not exist: {args.sample}", file=sys.stderr)
            return 2
        audio = read_sample(args.sample)
        rms = float(np.sqrt(np.mean(audio * audio)) + 1e-12)
        peak = float(np.max(np.abs(audio)))
        keyword, latency = detect(spotter, audio)
        result = {
            "kind": "positive",
            "prompt": "actual voice sample",
            "sample": str(args.sample),
            "detected": keyword is not None,
            "keyword": keyword,
            "latencySeconds": round(latency, 3),
            "rmsDbfs": round(20.0 * np.log10(rms), 2),
            "peak": round(peak, 4),
        }
        OUT_PATH.write_text(json.dumps(result) + "\n", encoding="utf-8")
        print(
            f"{'PASS' if keyword else 'FAIL'}: detected={keyword is not None} "
            f"keyword={keyword or '-'} rms={result['rmsDbfs']:.1f} dBFS "
            f"peak={peak:.3f}"
        )
        print(f"Log: {OUT_PATH}")
        return 0

    positive_hits = 0
    positive_total = 0
    negative_hits = 0
    negative_total = 0

    with OUT_PATH.open("w", encoding="utf-8") as log:
        for index, (kind, phrase) in enumerate(CASES, start=1):
            input(f"\n[{index}/{len(CASES)}] Press Enter, then say: {phrase!r}")
            print("Recording...")
            audio = record(args.mic_index, args.seconds)
            rms = float(np.sqrt(np.mean(audio * audio)) + 1e-12)
            peak = float(np.max(np.abs(audio)))
            dbfs = 20.0 * np.log10(rms)
            keyword, latency = detect(spotter, audio)
            hit = keyword is not None

            if kind == "positive":
                positive_total += 1
                positive_hits += int(hit)
            else:
                negative_total += 1
                negative_hits += int(hit)

            verdict = "PASS" if hit == (kind == "positive") else "FAIL"
            print(
                f"{verdict}: detected={hit} keyword={keyword or '-'} "
                f"rms={dbfs:.1f} dBFS peak={peak:.3f}"
            )
            log.write(json.dumps({
                "index": index,
                "kind": kind,
                "prompt": phrase,
                "detected": hit,
                "keyword": keyword,
                "latencySeconds": round(latency, 3),
                "rmsDbfs": round(dbfs, 2),
                "peak": round(peak, 4),
            }) + "\n")
            log.flush()

    print("\nSUMMARY")
    print(f"Positive recall: {positive_hits}/{positive_total}")
    print(f"Negative false accepts: {negative_hits}/{negative_total}")
    print(f"Log: {OUT_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
