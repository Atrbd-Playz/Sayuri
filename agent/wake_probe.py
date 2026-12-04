#!/usr/bin/env python3
"""What the wake engine hears, and whether the gate is muting it.

``wake.rs`` runs sherpa-onnx's keyword spotter inside the Tauri process, so the
only way to ask "did that phrase work?" used to be to say it out loud and watch
whether a window appeared. This probe asks the same engine directly, on a clip
you already have or on one it just recorded, and prints what it heard.

**It is a probe, not the wake layer.** ADR-0003 says nothing in ``agent/`` may
import or configure a wake engine, and that rule is about the *worker*: the
Python process the app spawns per session must never open a microphone or pull a
second copy of the model. Nothing here is imported by ``agent.py`` or by any
tool; it is a CLI a person runs, beside ``desktop_probe.py`` and
``whatsapp_probe.py``, for the same reason those exist — a capability that
changes under you should produce one specific line rather than a silent no-op.

Two facts shape the output, and both are recorded in
``docs/phase-1-pre-flight.md`` under Q2:

- **There is no per-hit confidence score.** ``KeywordSpotter.get_result()``
  returns a keyword string; the crate's ``KeywordResult`` carries keyword,
  tokens and timestamps and no score. The engine is a *boolean behind a
  configurable gate*, so tuning is done by **sweeping the threshold** and
  recording hit and false-accept rates per value (``--thresholds``), never by
  reading a number off one detection.
- **Suppression is the app's, not the engine's.** The gate lives in
  ``resident::WAKE_SUPPRESSION`` and is set by the frontend while a voice session
  is live. A probe process cannot read that static, so the app mirrors it to
  ``wake-suppression.json`` beside the settings document and this reads that
  file. A missed wake while the gate is muted is not an engine failure, and the
  point of printing it here is that the two are otherwise indistinguishable.

Read-only: it wakes nothing, sets no gate, starts no session and opens no
window. With no arguments it prints the engine configuration and the gate and
stops. It is not part of any test suite that needs a microphone.

    python agent/wake_probe.py
    python agent/wake_probe.py --file clip.wav
    python agent/wake_probe.py --dir clips --expect positive --thresholds 0.05,0.1,0.2
    python agent/wake_probe.py --mic 24 --seconds 3.5
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

if __package__ in (None, ""):  # running as `python agent/wake_probe.py`
    sys.path.insert(0, str(Path(__file__).resolve().parent))

REPO_ROOT = Path(__file__).resolve().parent.parent

#: Where the vendored wake assets live, resolved the way `wake.rs` resolves them —
#: from the repository, because a probe is run from a checkout and never shipped.
WAKE_DIR = REPO_ROOT / "agent" / "wake"

#: The four files that make a directory a usable keyword-spotter model.
#:
#: `wake.rs::model_dir` scans `agent/wake/sherpa-kws` for a directory that has
#: all four rather than naming one, because the directory is named after the
#: release it came from. This used to be a hard-coded path *without* the
#: `sherpa-kws` component, so the probe reported "the model is not present" on a
#: machine that had it — and a measurement tool that cannot find the engine
#: reports a healthy engine as missing, which is the one failure a probe must
#: not have.
MODEL_FILES = (
    "encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx",
    "decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx",
    "joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx",
    "tokens.txt",
)


def resolve_model_dir(roots: list[Path]) -> Path | None:
    """The first directory under any of `roots` that holds a complete model."""
    for root in roots:
        if not root.is_dir():
            continue
        for entry in sorted(root.iterdir()):
            if entry.is_dir() and all((entry / name).is_file() for name in MODEL_FILES):
                return entry
    return None


def model_dir() -> Path | None:
    """The model this checkout would load, or `None` when it has no assets.

    `LUMINE_WAKE_MODEL_DIR` is honoured first, exactly as the listener honours
    it: a probe pointed at a candidate model has to measure *that* model.
    """
    import os

    roots: list[Path] = []
    override = os.environ.get("LUMINE_WAKE_MODEL_DIR")
    if override:
        roots.append(Path(override))
    roots.append(WAKE_DIR / "sherpa-kws")
    return resolve_model_dir(roots)


#: The file the *listener* loads (`wake.rs::KEYWORDS_FILE`).
#:
#: A keywords file holds tokens, not words, so it cannot be generated from the
#: phrase list. Tuning must run against the file the app actually ships, or the
#: numbers describe a detector nobody runs — the reason the historical
#: `keywords_sayuri.txt` is a separate, explicitly-named choice on the benches
#: instead of this default.
KEYWORDS_FILE = WAKE_DIR / "keywords_actual_voice.txt"

#: What `wake.rs::create_spotter` hard-codes for the boost.
KEYWORDS_SCORE = 2.0
#: What a document that says nothing about `wake.threshold` gets.
DEFAULT_THRESHOLD = 0.05

SAMPLE_RATE = 16_000
#: `wake.rs` feeds the spotter in 20 ms blocks; chunking the same way is what
#: makes the reported latency comparable to the listener's own.
CHUNK_SAMPLES = 320

CLIP_SUFFIXES = (".wav", ".flac")

#: Where the app mirrors `resident::WAKE_SUPPRESSION`. Named once here; the
#: Rust side's `suppression_status_path` is the authority on the directory.
STATUS_FILENAME = "wake-suppression.json"


# --------------------------------------------------------------------------
# Pure helpers. These are what `tests/test_wake_probe.py` exercises, because
# they are the parts that can be wrong without a microphone.
# --------------------------------------------------------------------------


def parse_thresholds(text: str) -> list[float]:
    """Parse ``"0.05,0.1"`` into floats, refusing anything out of range.

    A threshold outside ``[0, 1]`` is a typo, not a preference: the engine
    treats it as a gate that never opens or never closes, and a sweep that
    silently reports ``0/4 hits`` for that reason is the kind of number this
    probe exists to not produce.
    """
    values: list[float] = []
    for piece in text.split(","):
        piece = piece.strip()
        if not piece:
            continue
        value = float(piece)
        if not 0.0 <= value <= 1.0:
            raise ValueError(f"Threshold {value} is outside 0..1")
        if value not in values:
            values.append(value)
    if not values:
        raise ValueError("No thresholds given")
    return values


@dataclass(frozen=True)
class GateStatus:
    """What the app last said about the wake gate.

    ``state`` is ``muted``, ``clean`` or ``unknown``. ``unknown`` is a real
    answer and not an error: no file means the app has not set the gate since
    the mirror existed, or is not running, and neither of those is "she is
    listening".
    """

    state: str
    reason: str
    age_seconds: float | None
    path: Path | None

    @property
    def muted(self) -> bool:
        return self.state == "muted"


def read_gate(path: Path | None, now_ms: float) -> GateStatus:
    """Read the mirror, mapping every failure to ``unknown`` rather than a guess."""
    if path is None:
        return GateStatus("unknown", "", None, None)
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return GateStatus("unknown", "", None, path)
    if not isinstance(payload, dict):
        return GateStatus("unknown", "", None, path)
    suppressed = payload.get("suppressed")
    if not isinstance(suppressed, bool):
        return GateStatus("unknown", "", None, path)
    updated = payload.get("updatedAtMs")
    age = None
    if isinstance(updated, (int, float)) and updated > 0:
        age = max(0.0, (now_ms - float(updated)) / 1000.0)
    reason = payload.get("reason")
    return GateStatus(
        "muted" if suppressed else "clean",
        reason if isinstance(reason, str) else "",
        age,
        path,
    )


def status_path() -> Path | None:
    """The app's data directory plus the mirror's name, or ``None``.

    Reuses `settings.config_store.app_local_data_dir` rather than restating the
    platform table: the identifier moved once already (`com.art.lumine-ui` ->
    `com.art.lumine`), and two copies of "where the app writes" is how a probe
    ends up reading a file nobody updates.
    """
    try:
        from settings.config_store import app_local_data_dir
    except ImportError:  # pragma: no cover - loaded as a package
        try:
            from agent.settings.config_store import app_local_data_dir  # type: ignore
        except ImportError:
            return None
    directory = app_local_data_dir()
    return None if directory is None else directory / STATUS_FILENAME


def document_threshold() -> float | None:
    """The threshold the saved document configures, if one can be read.

    Read as plain JSON rather than through `config_store.load`, because the
    probe must not fail on a document the app would reject — it reports what is
    there, and validation is the app's job.
    """
    try:
        from settings.config_store import config_path_candidates
    except ImportError:  # pragma: no cover - loaded as a package
        try:
            from agent.settings.config_store import config_path_candidates  # type: ignore
        except ImportError:
            return None
    for candidate in config_path_candidates():
        try:
            document = json.loads(candidate.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        wake = document.get("wake") if isinstance(document, dict) else None
        threshold = wake.get("threshold") if isinstance(wake, dict) else None
        if isinstance(threshold, (int, float)) and 0.0 <= float(threshold) <= 1.0:
            return float(threshold)
        return None
    return None


def keyword_lines(path: Path) -> list[str]:
    """The keyword entries in a keywords file, without the ``#`` comments."""
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return []
    return [line.strip() for line in text.splitlines() if line.strip() and not line.startswith("#")]


def sweep_verdict(hits: int, total: int, expect: str) -> str:
    """One line summarising a sweep row, in the terms that expectation means.

    ``positive`` counts what was found; ``negative`` counts what should not have
    been. Restating both as "hits" is how a false-accept sweep reads as a
    success — the mistake the recorded Q2 numbers avoid by naming each column.
    """
    if total == 0:
        return "no clips"
    if expect == "negative":
        return f"{hits} false accept{'s' if hits != 1 else ''} / {total}"
    if expect == "positive":
        return f"{hits} / {total} hit{'s' if hits != 1 else ''}"
    return f"{hits} detected / {total}"


# --------------------------------------------------------------------------
# Audio and the engine.
# --------------------------------------------------------------------------


def _numpy():
    import numpy as np

    return np


def normalize(audio):
    np = _numpy()
    peak = float(np.max(np.abs(audio)) + 1e-12)
    return (audio / peak * 0.7).astype(np.float32)


def to_sixteen_k(audio, sample_rate: int):
    """Resample to 16 kHz mono by linear interpolation, the way the benches do.

    Not a filter: the probe's job is to reproduce what the listener hears from
    the same microphone, and the listener asks the device for 16 kHz directly.
    A device that refuses is the interesting case, and measuring it through a
    second resampler would describe this script instead.
    """
    np = _numpy()
    if sample_rate == SAMPLE_RATE:
        return normalize(audio)
    output_length = int(round(len(audio) * SAMPLE_RATE / sample_rate))
    if output_length < 2:
        return audio
    positions = np.linspace(0, len(audio) - 1, output_length)
    resampled = np.interp(positions, np.arange(len(audio)), audio).astype(np.float32)
    return normalize(resampled)


def read_clip(path: Path):
    import soundfile as sf

    audio, sample_rate = sf.read(path, dtype="float32", always_2d=False)
    if getattr(audio, "ndim", 1) > 1:
        audio = audio[:, 0]
    return to_sixteen_k(audio, int(sample_rate))


def record(mic_index: int, seconds: float):
    import sounddevice as sd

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
    return to_sixteen_k(data[:, 0], native_rate)


def build_spotter(model: Path, threshold: float, keywords: Path | None = None):
    """One spotter per threshold.

    `keywords_threshold` is a construction-time field on the config, and the
    engine exposes no score to re-gate afterwards, so a sweep is N spotter
    constructions. That is the cost the missing score buys, and it is cheaper
    than a demo.

    `keywords` defaults to the file the listener loads. It is a parameter
    because the historical list is measured on purpose — the clips in
    `agent/wake/clips` were made for two different spellings, and a clip can
    only be judged against the file it was recorded for.
    """
    import sherpa_onnx

    return sherpa_onnx.KeywordSpotter(
        tokens=str(model / "tokens.txt"),
        encoder=str(model / "encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"),
        decoder=str(model / "decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"),
        joiner=str(model / "joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx"),
        keywords_file=str(keywords or KEYWORDS_FILE),
        keywords_score=KEYWORDS_SCORE,
        keywords_threshold=threshold,
        num_threads=2,
        sample_rate=SAMPLE_RATE,
        num_trailing_blanks=1,
    )


@dataclass(frozen=True)
class Detection:
    heard: str | None
    latency_seconds: float


def detect(spotter: Any, audio) -> Detection:
    """Feed the clip in the listener's own 20 ms blocks and report the first hit."""
    started = time.perf_counter()
    stream = spotter.create_stream()
    for offset in range(0, len(audio), CHUNK_SAMPLES):
        stream.accept_waveform(SAMPLE_RATE, audio[offset : offset + CHUNK_SAMPLES])
        while spotter.is_ready(stream):
            spotter.decode_stream(stream)
        keyword = spotter.get_result(stream)
        if keyword:
            return Detection(str(keyword).strip(), time.perf_counter() - started)
    return Detection(None, time.perf_counter() - started)


# --------------------------------------------------------------------------
# Reporting.
# --------------------------------------------------------------------------


def engine_lines(model: Path | None, configured: float | None) -> list[str]:
    lines = ["engine"]
    if model is None:
        lines.append("  model        not found")
        lines.append("  status       no model assets in this checkout")
        lines.append("               (agent/wake/** is ignored; see agent/wake/README.md)")
    else:
        lines.append(f"  model        {model.parent.name}/{model.name}")
        lines.append("  status       ready")
    if KEYWORDS_FILE.is_file():
        lines.append(f"  keywords     {KEYWORDS_FILE.name}  (the listener's file)")
        for entry in keyword_lines(KEYWORDS_FILE):
            lines.append(f"               {entry}")
    else:
        lines.append(f"  keywords     {KEYWORDS_FILE.name} is missing")
    lines.append(f"  boost        {KEYWORDS_SCORE}")
    if configured is None:
        lines.append(f"  threshold    {DEFAULT_THRESHOLD}  (no saved document sets one)")
    else:
        lines.append(f"  threshold    {configured}  (from the saved document)")
    lines.append("  note         this engine reports a keyword, not a score;")
    lines.append("               tune with --thresholds, not by reading a number")
    return lines


def gate_lines(status: GateStatus) -> list[str]:
    lines = ["gate"]
    if status.state == "unknown":
        lines.append("  state        unknown")
        lines.append("               no mirror to read; run the app once with a session,")
        lines.append("               or pass --status-file")
    else:
        label = "muted" if status.muted else "listening"
        age = f"{status.age_seconds:.0f}s ago" if status.age_seconds is not None else "unknown time"
        lines.append(f"  state        {label}  (last changed {age})")
        if status.muted and status.reason:
            lines.append(f"  reason       {status.reason}")
        if status.muted:
            lines.append("               a wake now would be dropped by the gate, not by the engine")
    if status.path is not None:
        lines.append(f"  mirror       {status.path}")
    return lines


def collect_clips(args: argparse.Namespace) -> list[Path]:
    clips: list[Path] = []
    for name in args.file or []:
        clips.append(Path(name))
    if args.dir:
        directory = Path(args.dir)
        clips.extend(
            sorted(
                path
                for path in directory.iterdir()
                if path.is_file() and path.suffix.lower() in CLIP_SUFFIXES
            )
        )
    return clips


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="What the wake engine hears, without a demo.",
    )
    parser.add_argument("--file", action="append", help="a WAV/FLAC clip, repeatable")
    parser.add_argument("--dir", help="a folder of WAV/FLAC clips")
    parser.add_argument("--expect", choices=("positive", "negative", "none"), default="none")
    parser.add_argument(
        "--thresholds",
        help="comma-separated thresholds to sweep, e.g. 0.05,0.1,0.2",
    )
    parser.add_argument("--threshold", type=float, help="a single threshold to report at")
    parser.add_argument("--mic", type=int, help="record one clip from this input device")
    parser.add_argument("--seconds", type=float, default=3.5, help="recording length")
    parser.add_argument("--status-file", type=Path, help="the gate mirror to read")
    parser.add_argument("--json", action="store_true", help="machine-readable output")
    args = parser.parse_args(argv)

    configured = document_threshold()
    gate = read_gate(
        args.status_file or status_path(),
        time.time() * 1000.0,
    )

    if args.thresholds:
        try:
            thresholds = parse_thresholds(args.thresholds)
        except ValueError as exc:
            print(f"--thresholds: {exc}", file=sys.stderr)
            return 2
    elif args.threshold is not None:
        if not 0.0 <= args.threshold <= 1.0:
            print("--threshold must be between 0 and 1", file=sys.stderr)
            return 2
        thresholds = [args.threshold]
    else:
        thresholds = [configured if configured is not None else DEFAULT_THRESHOLD]

    clips = collect_clips(args)
    recordings: list[Any] = []
    if args.mic is not None:
        try:
            recordings.append(record(args.mic, args.seconds))
        except Exception as exc:  # noqa: BLE001 - a device error is the report
            print(f"Could not record from device {args.mic}: {exc}", file=sys.stderr)
            return 2

    rows: list[dict[str, Any]] = []
    model = model_dir()
    if clips or recordings:
        if model is None:
            print(
                "The wake model is not present; see agent/wake/README.md.",
                file=sys.stderr,
            )
            for line in engine_lines(model, configured) + gate_lines(gate):
                print(line)
            return 2
        if not KEYWORDS_FILE.is_file():
            print(f"The keywords file is missing: {KEYWORDS_FILE}", file=sys.stderr)
            return 2
        try:
            spotters = {
                threshold: build_spotter(model, threshold) for threshold in thresholds
            }
        except Exception as exc:  # noqa: BLE001 - construction failure is the report
            print(f"The wake engine could not start: {exc}", file=sys.stderr)
            return 2

        for path in clips:
            try:
                audio = read_clip(path)
            except Exception as exc:  # noqa: BLE001
                rows.append({"clip": str(path), "error": str(exc)})
                continue
            rows.append(_row(str(path), audio, spotters, thresholds))
        for index, audio in enumerate(recordings, start=1):
            rows.append(_row(f"microphone take {index}", audio, spotters, thresholds))

    if args.json:
        print(
            json.dumps(
                {
                    "engine": {
                        "model": model.name if model is not None else None,
                        "keywords": KEYWORDS_FILE.name,
                        "keywordsPresent": KEYWORDS_FILE.is_file(),
                        "modelPresent": model is not None,
                        "boost": KEYWORDS_SCORE,
                        "configuredThreshold": configured,
                        "thresholds": thresholds,
                    },
                    "gate": {
                        "state": gate.state,
                        "reason": gate.reason,
                        "ageSeconds": gate.age_seconds,
                        "path": str(gate.path) if gate.path is not None else None,
                    },
                    "clips": rows,
                },
                indent=2,
            )
        )
        return 0

    for line in engine_lines(model, configured):
        print(line)
    for line in gate_lines(gate):
        print(line)

    if not rows:
        print("\nNo clips to measure. Pass --file, --dir, or --mic.")
        return 0

    print("\nclips")
    header = f"  {'clip':<34} {'heard':<18} {'latency':>8}"
    for threshold in thresholds:
        header += f" {threshold:>7}"
    print(header)
    for row in rows:
        if "error" in row:
            print(f"  {row['clip']:<34} unreadable: {row['error']}")
            continue
        heard = row["heard"] or "-"
        line = f"  {row['clip'][:34]:<34} {heard[:18]:<18} {row['latency']:>7.2f}s"
        for threshold in thresholds:
            mark = "hit" if row["detected"][threshold] else "-"
            line += f" {mark:>7}"
        print(line)

    print("\nsweep")
    for threshold in thresholds:
        hits = sum(1 for row in rows if row.get("detected", {}).get(threshold))
        print(f"  @{threshold:<6} {sweep_verdict(hits, len(rows), args.expect)}")
    return 0


def _row(label: str, audio, spotters: dict[float, Any], thresholds: list[float]) -> dict[str, Any]:
    """Measure one clip at every threshold, reporting the latency at the first."""
    detected: dict[float, bool] = {}
    heard: str | None = None
    latency = 0.0
    for index, threshold in enumerate(thresholds):
        result = detect(spotters[threshold], audio)
        detected[threshold] = result.heard is not None
        if index == 0:
            heard = result.heard
            latency = result.latency_seconds
        elif heard is None and result.heard is not None:
            # A higher threshold can only ever hear less; this branch keeps the
            # table honest if the engine ever reports otherwise, rather than
            # hiding a contradiction behind the first column.
            heard = result.heard
    return {
        "clip": label,
        "heard": heard,
        "latency": latency,
        "detected": detected,
    }


if __name__ == "__main__":
    raise SystemExit(main())
