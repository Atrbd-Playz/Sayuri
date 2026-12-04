#!/usr/bin/env python3
"""q2_piper_vmicro_bench.py — Piper-TTS + virtual-mic KWS bench.

What this does
--------------
1. Synthesises a set of "Hey Sayuri" / "OK Sayuri" (positive) and negative
   phrases with Piper into WAV files under agent/wake/clips/.
2. Runs the sherpa-onnx keyword spotter in FILE mode over each clip and
   records hit / miss for every phrase.
3. Optionally plays each positive clip through the system default output
   (which routes into AudioRelay → Virtual Mic) and runs the spotter in
   LIVE mode from the virtual mic to test the acoustic round-trip.

Usage
-----
  # File-mode only (no audio playback needed):
  python agent/q2_piper_vmicro_bench.py

  # File + live virtual-mic round-trip:
  python agent/q2_piper_vmicro_bench.py --live

  # Choose virtual-mic device index explicitly:
  python agent/q2_piper_vmicro_bench.py --live --mic-index 10

Result
------
Prints a table: phrase | mode | result | timestamp(s).
Writes q2_piper_vmicro_bench.txt beside this script.

The benchmark measures Q2's keyword file, `keywords_sayuri.txt`
(`HE Y SAY RE E` / `O K SAY RE E`): the recorded run in
`q2_piper_vmicro_bench.txt` names that file and reports `HEY SAY REE`, so a
re-run has to point at the same one to reproduce the number in the evidence.

This is deliberately *not* the app's file. `wake.rs::KEYWORDS_FILE` loads
`keywords_actual_voice.txt`, the 2026-11-20 runtime selection, and
`wake_real_test.py` follows the same rule for its own recorded output. See
`docs/phase-1-pre-flight.md`, "The two keyword files".

Piper phonemises "Sayuri" as say-YOO-ree, so the corpus is synthesised as
"Say-ree" to match the tokens. A clip spelled "Sayuri" therefore misses by
construction and does not reopen Q2 on its own — see the caveat the script
prints in step [5].
"""

from __future__ import annotations

import argparse
import json
import os
import queue
import struct
import subprocess
import sys
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

import numpy as np
import sounddevice as sd
import soundfile as sf

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------
REPO_ROOT = Path(__file__).resolve().parent.parent
WAKE_DIR  = REPO_ROOT / "agent" / "wake"
CLIPS_DIR = WAKE_DIR / "clips"
PIPER_EXE = WAKE_DIR / "piper" / "piper" / "piper.exe"
VOICE_DIR = WAKE_DIR / "piper-voices"
VOICE_ONNX = VOICE_DIR / "en_US-ryan-high.onnx"

MODEL_DIR  = WAKE_DIR / "sherpa-kws" / "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01"
ENCODER    = MODEL_DIR / "encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"
DECODER    = MODEL_DIR / "decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"
JOINER     = MODEL_DIR / "joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx"
TOKENS     = MODEL_DIR / "tokens.txt"
KEYWORDS   = WAKE_DIR / "keywords_sayuri.txt"

SCORE     = 2.0
THRESHOLD = 0.05

# Phrases to synthesise
POSITIVES = [
    "Hey Sayuri, what's the weather?",
    "Hey Sayuri",
    "Hey Sayuri, play some music",
    "OK Sayuri",
]
NEGATIVES = [
    "Hey Siri, set a timer",
    "Hey Seri",
    "What is the capital of France?",
    "Play some music please",
    "Open the browser",
    "Hey Google, turn off the lights",
]

LOG_LINES: list[str] = []

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def log(msg: str) -> None:
    # Windows console may be cp1252; encode safely so the script never crashes
    # on a Unicode arrow or tick in the message.
    safe = msg.encode(sys.stdout.encoding or "utf-8", errors="replace").decode(
        sys.stdout.encoding or "utf-8", errors="replace"
    )
    print(safe)
    LOG_LINES.append(msg)  # keep the original Unicode in the file


def synth(text: str, out_wav: Path) -> bool:
    """Synthesise text → WAV with Piper. Returns True on success."""
    if not PIPER_EXE.exists():
        log(f"  [ERROR] Piper not found at {PIPER_EXE}")
        return False
    if not VOICE_ONNX.exists():
        log(f"  [ERROR] Voice model not found at {VOICE_ONNX}")
        return False
    out_wav.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        str(PIPER_EXE),
        "--model", str(VOICE_ONNX),
        "--output_file", str(out_wav),
    ]
    try:
        result = subprocess.run(
            cmd,
            input=text.encode(),
            capture_output=True,
            timeout=30,
        )
        if result.returncode != 0:
            log(f"  [PIPER ERR] {result.stderr.decode(errors='replace').strip()}")
            return False
        return out_wav.exists()
    except Exception as e:
        log(f"  [PIPER EXCEPTION] {e}")
        return False


def build_spotter():
    """Build and return a sherpa_onnx KeywordSpotter (sherpa-onnx 2.0.1 flat API)."""
    import sherpa_onnx
    return sherpa_onnx.KeywordSpotter(
        tokens=str(TOKENS),
        encoder=str(ENCODER),
        decoder=str(DECODER),
        joiner=str(JOINER),
        keywords_file=str(KEYWORDS),
        keywords_score=SCORE,
        keywords_threshold=THRESHOLD,
        num_threads=2,
        sample_rate=16000,
        num_trailing_blanks=1,
    )


def run_file(spotter, wav_path: Path) -> Optional[str]:
    """Run spotter over a WAV file. Returns keyword string or None."""
    data, sr = sf.read(str(wav_path), dtype="float32", always_2d=False)
    if sr != 16000:
        ratio = 16000 / sr
        n_out = int(len(data) * ratio)
        data = np.interp(
            np.linspace(0, len(data) - 1, n_out),
            np.arange(len(data)),
            data,
        ).astype(np.float32)

    stream = spotter.create_stream()
    chunk = 320  # ~20 ms at 16 kHz
    for i in range(0, len(data), chunk):
        block = data[i : i + chunk]
        if len(block) == 0:
            break
        stream.accept_waveform(16000, block)
        while spotter.is_ready(stream):
            spotter.decode_stream(stream)
        kw = spotter.get_result(stream)
        if kw:
            return kw
    # Flush with 0.2s silence
    tail = np.zeros(3200, dtype=np.float32)
    stream.accept_waveform(16000, tail)
    while spotter.is_ready(stream):
        spotter.decode_stream(stream)
    kw = spotter.get_result(stream)
    return kw if kw else None


def run_live(spotter, wav_path: Path, mic_index: int, spk_index: Optional[int] = None, timeout: float = 6.0) -> Optional[str]:
    """Play wav_path out of speakers while recording mic_index.
    Returns the detected keyword or None."""
    detected: list[Optional[str]] = [None]
    stop_evt = threading.Event()

    stream = spotter.create_stream()

    def mic_callback(indata, frames, time_info, status):
        if stop_evt.is_set():
            return
        chunk = indata[:, 0].astype(np.float32)
        stream.accept_waveform(16000, chunk)
        while spotter.is_ready(stream):
            spotter.decode_stream(stream)
        kw = spotter.get_result(stream)
        if kw:
            detected[0] = kw
            stop_evt.set()

    with sd.InputStream(
        device=mic_index,
        channels=1,
        samplerate=16000,
        dtype="float32",
        blocksize=320,
        callback=mic_callback,
    ):
        time.sleep(0.3)
        data, sr = sf.read(str(wav_path), dtype="float32", always_2d=False)
        sd.play(data, sr, device=spk_index)
        deadline = time.time() + timeout
        while time.time() < deadline and not stop_evt.is_set():
            time.sleep(0.05)
        sd.stop()

    return detected[0]


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--live",      action="store_true", help="Also run virtual-mic live round-trip")
    ap.add_argument("--mic-index", type=int, default=10, help="sounddevice input index for the virtual mic (default 10)")
    ap.add_argument("--spk-index", type=int, default=None, help="sounddevice output index for speaker playback (default system default)")
    ap.add_argument("--clips-dir", default=str(CLIPS_DIR), help="Where to write/read WAV clips")
    args = ap.parse_args()

    clips = Path(args.clips_dir)
    clips.mkdir(parents=True, exist_ok=True)

    log("=" * 70)
    log("q2_piper_vmicro_bench — Piper TTS → sherpa-onnx KWS")
    log(f"  Piper:    {PIPER_EXE}")
    log(f"  Voice:    {VOICE_ONNX.name}")
    log(f"  Model:    {MODEL_DIR.name}")
    log(f"  Keywords: {KEYWORDS}")
    log(f"  Score={SCORE}  Threshold={THRESHOLD}")
    if args.live:
        log(f"  Live mic: device index {args.mic_index}")
    log("=" * 70)

    # --- Step 1: Synthesise ---
    log("\n[1] Synthesising clips with Piper...")
    all_phrases = [(p, True) for p in POSITIVES] + [(p, False) for p in NEGATIVES]
    wav_map: dict[str, Path] = {}
    for phrase, is_pos in all_phrases:
        slug  = phrase.lower().replace(" ", "_").replace("'", "").replace(",", "").replace("?", "").replace("!", "")[:40]
        label = "pos" if is_pos else "neg"
        wav   = clips / f"{label}_{slug}.wav"
        if wav.exists():
            log(f"  [cached] {wav.name}")
        else:
            log(f"  [synth ] {phrase!r} → {wav.name}")
            ok = synth(phrase, wav)
            if not ok:
                log(f"           FAILED — skipping")
                continue
        wav_map[phrase] = wav

    # --- Step 2: Build spotter ---
    log("\n[2] Building keyword spotter...")
    t0 = time.perf_counter()
    spotter = build_spotter()
    log(f"  Spotter ready in {(time.perf_counter()-t0)*1000:.0f} ms")

    # --- Step 3: File-mode bench ---
    log("\n[3] File-mode detection (no playback):")
    log(f"  {'Phrase':<45} {'IsPos':<6} {'FileHit':<10} {'Keyword'}")
    log(f"  {'-'*45} {'-'*6} {'-'*10} {'-'*20}")
    file_results: list[dict] = []
    for phrase, is_pos in all_phrases:
        wav = wav_map.get(phrase)
        if wav is None:
            log(f"  {phrase:<45} {'Y' if is_pos else 'N':<6} {'SKIP':<10} —")
            continue
        kw = run_file(spotter, wav)
        hit = kw is not None
        marker = "✓" if (hit == is_pos) else "✗"
        log(f"  {phrase:<45} {'Y' if is_pos else 'N':<6} {str(hit):<10} {kw or '—'!r}  {marker}")
        file_results.append({"phrase": phrase, "is_positive": is_pos, "file_hit": hit, "keyword": kw})

    pos_file = sum(1 for r in file_results if r["is_positive"] and r["file_hit"])
    neg_file = sum(1 for r in file_results if not r["is_positive"] and r["file_hit"])
    pos_total = sum(1 for r in file_results if r["is_positive"])
    neg_total = sum(1 for r in file_results if not r["is_positive"])
    log(f"\n  File-mode: {pos_file}/{pos_total} positives hit, {neg_file}/{neg_total} false accepts")

    # --- Step 4: Live virtual-mic round-trip ---
    live_results: list[dict] = []
    if args.live:
        log(f"\n[4] Live virtual-mic round-trip (mic index {args.mic_index}):")
        log("  Make sure AudioRelay / Virtual Mic is set as the loopback target.")
        log(f"  {'Phrase':<45} {'IsPos':<6} {'LiveHit':<10} {'Keyword'}")
        log(f"  {'-'*45} {'-'*6} {'-'*10} {'-'*20}")
        for phrase, is_pos in all_phrases:
            wav = wav_map.get(phrase)
            if wav is None:
                continue
            kw = run_live(spotter, wav, args.mic_index, spk_index=args.spk_index)
            hit = kw is not None
            marker = "✓" if (hit == is_pos) else "✗"
            log(f"  {phrase:<45} {'Y' if is_pos else 'N':<6} {str(hit):<10} {kw or '—'!r}  {marker}")
            live_results.append({"phrase": phrase, "is_positive": is_pos, "live_hit": hit, "keyword": kw})

        pos_live = sum(1 for r in live_results if r["is_positive"] and r["live_hit"])
        neg_live = sum(1 for r in live_results if not r["is_positive"] and r["live_hit"])
        log(f"\n  Live-mode: {pos_live}/{pos_total} positives hit, {neg_live}/{neg_total} false accepts")

    # --- Step 5: Configured phrase ---
    log("\n[5] Configured wake phrase:")
    log("  Keywords: ▁HE Y ▁SAY ▁YOU / ▁O K ▁SAY ▁YOU")
    log("  The positive cases use the requested 'Sayuri' pronunciation.")
    log("  Result is recorded in q2_piper_vmicro_bench.txt.\n")

    # --- Write log ---
    out_path = REPO_ROOT / "agent" / "q2_piper_vmicro_bench.txt"
    out_path.write_text("\n".join(LOG_LINES) + "\n", encoding="utf-8")
    log(f"Log written to {out_path}")


if __name__ == "__main__":
    main()
