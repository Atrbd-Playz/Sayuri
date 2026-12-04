#!/usr/bin/env python3
"""Does the wake path work, end to end, without saying anything into it?

`wake_probe.py` answers "what does the engine hear on *this* clip?". This answers
"does the shipped wake path work at all?" — it knows which clips in the repository
are supposed to trigger her and which are supposed to be ignored, it knows what
the keywords file actually decodes to, and it says when a green engine is behind a
closed gate.

## Why it is staged

1. **`config`** — read-only, and it is where the surprising failures live. The
   model is present, the keywords file decodes to the phrase the settings page
   advertises, the threshold is the one the saved document sets, and the gate is
   not muted. A wake that fails here is not an engine problem, and running the
   engine first would describe the wrong thing.
2. **`engine`** — the clips in `agent/wake/clips`, split by their own filenames
   into `pos_` (must trigger) and `neg_` (must not). This is the sweep
   `wake_probe.py --dir --expect` performs, but with the expectation attached to
   each clip rather than supplied by the caller, which is the difference between
   a measurement and a test.
3. **`audio`** — opt-in. Records from a real device and runs detection on that.
   It is the only stage that needs a microphone, and it is **not** run by default:
   a smoke test that opens a device on a call is a smoke test nobody runs twice.

## What it deliberately does not do

It does not re-implement the wake-phrase strip. `wake.rs::strip_wake_phrase`
removes "Hey Sayuri" from the captured transcript, and a second implementation in
Python would be a second answer to the same question — the class of bug this
repository keeps finding. That rule is covered by `cargo test --lib wake::`; what
this checks is the *premise* it rests on, by transcribing a request-carrying clip
with the same offline model and asserting the request survives.

Read-only by default. Wakes nothing, opens no window, sets no gate, starts no
session.

    python agent/wake_smoke.py                 # config + engine, no microphone
    python agent/wake_smoke.py --stage config  # facts only, no model load
    python agent/wake_smoke.py --stage audio --mic 1 --seconds 3.5
    python agent/wake_smoke.py --json
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

if __package__ in (None, ""):  # running as `python agent/wake_smoke.py`
    sys.path.insert(0, str(Path(__file__).resolve().parent))

try:
    import wake_probe as probe
except ImportError:  # pragma: no cover - loaded as a package
    from agent import wake_probe as probe  # type: ignore

#: Ordered, so `--stage` is a comparison rather than a set membership test, and a
#: typo cannot silently mean "everything". `audio` is last because it is the only
#: one that opens a device.
STAGES = ("config", "engine", "audio")

#: Spelled the way anyone reaching for this will type it. `safe`/`read` mean the
#: facts-only stage, because that is the one that is always safe to run.
ALIASES = {
    "full": "audio",
    "all": "audio",
    "read": "config",
    "safe": "config",
    "read-only": "config",
}
STAGE_ALL = "audio"

CLIPS_DIR = probe.REPO_ROOT / "agent" / "wake" / "clips"
POSITIVE_PREFIX = "pos_"
NEGATIVE_PREFIX = "neg_"

#: The list the Q2 bench measured and the clips `say-ree` were recorded for.
#:
#: It is not the file she loads — `wake.rs::KEYWORDS_FILE` is `keywords_actual_voice.txt` — and
#: the two are mutually exclusive by design: neither detects the other's clips,
#: because they spell two different pronunciations of one name. Keeping this
#: pairing is what makes both partitions measurable instead of one of them
#: permanently red.
HISTORICAL_KEYWORDS = probe.WAKE_DIR / "keywords_sayuri.txt"
HISTORICAL_SPELLINGS = ("say-ree", "sayree", "sairee")

#: Silence appended to every clip before detection.
#:
#: Half a second, and it is not padding for the model's benefit: the live
#: listener's stream never ends at the phrase, and `pos_hey_sayuri.wav` does, so
#: the spotter is asked to complete a keyword it has not yet heard the end of.
#: Measured: without this the bare positive misses and the same phrase followed
#: by a request hits.
TAIL_SECONDS = 0.5

#: The offline transcription model `wake.rs::create_recognizer` loads.
ASR_DIR = probe.REPO_ROOT / "agent" / "wake" / "asr-offline"

#: What the settings page advertises as her wake phrase (`WakePage.tsx::phrases`).
#:
#: Kept here as a literal on purpose. A keywords file holds *tokens*, so nothing
#: in the repository states the product phrase in words; this is the smoke test
#: asserting that the file the listener loads still decodes to what the page
#: tells the user she answers to. A mismatch means one of the two moved.
EXPECTED_PHRASES = ("hey sayuri", "ok sayuri")


# --------------------------------------------------------------------------
# Pure helpers. `tests/test_wake_smoke.py` exercises these, because they are the
# parts that can be wrong without a microphone or a model.
# --------------------------------------------------------------------------


def words_of_line(line: str) -> list[str]:
    """Join a keywords file's sentencepiece tokens back into the words they encode.

    `wake.rs` builds the *expected* phrase the same way its own test does: `▁`
    opens a word and the tokens after it continue it. `▁HE Y ▁SAY ▁YOU` is
    therefore "HEY SAY YOU" and not four words, which is the whole reason a
    keywords file cannot be read as text.
    """
    words: list[str] = []
    for token in line.split():
        opens_word = token.startswith("▁")
        text = token.lstrip("▁")
        if opens_word or not words:
            words.append(text)
        else:
            words[-1] += text
    return [word for word in words if word]


def keyword_phrases(path: Path) -> list[str]:
    """Every entry in a keywords file, as lowercase words joined by spaces."""
    phrases: list[str] = []
    for line in probe.keyword_lines(path):
        words = words_of_line(line)
        if words:
            phrases.append(" ".join(words).lower())
    return phrases


def phrase_structure_matches(phrases: list[str], expected: tuple[str, ...]) -> bool:
    """Whether a keywords file still describes the phrases the page advertises.

    The *name* is deliberately not compared. A keywords file encodes sound, not
    spelling — `▁SAY ▁YOU` is how this model writes the sound of "Sayuri", and
    comparing it to the word would report a working detector as broken (and is
    the same mistake as reading the file as text). What can be checked is the
    structure: one entry per advertised phrase, the greeting each one starts
    with, and one shared name tail across all of them.
    """
    if len(phrases) != len(expected) or not phrases:
        return False
    greetings = [phrase.split()[0] for phrase in phrases]
    if greetings != [phrase.split()[0] for phrase in expected]:
        return False
    tails = {" ".join(phrase.split()[1:]) for phrase in phrases}
    return len(tails) == 1 and "" not in tails


def keywords_for(name: str) -> Path:
    """The keywords file a clip is evidence for, from its own spelling.

    A negative belongs to the file that ships: it is a claim about what she must
    not wake to. A positive belongs to the pronunciation it was recorded with.
    """
    stem = Path(name).stem.lower()
    if any(spelling in stem for spelling in HISTORICAL_SPELLINGS):
        return HISTORICAL_KEYWORDS
    return probe.KEYWORDS_FILE


def with_tail(audio):
    """`audio` followed by `TAIL_SECONDS` of silence, as the microphone delivers it."""
    import numpy as np

    return np.concatenate([audio, np.zeros(int(TAIL_SECONDS * probe.SAMPLE_RATE), dtype=np.float32)])


def classify_clip(name: str) -> str:
    """`positive`, `negative`, or `unclassified`, from the clip's own filename.

    The names are the expectation. Splitting it out of the runner is what makes
    "the negatives were never run" a thing a test can catch.
    """
    stem = Path(name).stem.lower()
    if stem.startswith(POSITIVE_PREFIX):
        return "positive"
    if stem.startswith(NEGATIVE_PREFIX):
        return "negative"
    return "unclassified"


def bare_wake(name: str) -> bool:
    """Whether a positive clip is the phrase with nothing after it.

    `pos_hey_say-ree` is a bare wake and `pos_hey_say-ree_play_some_music` is a
    request. The line between them matters because the first must start a session
    that waits (ADR-0007 #6) and the second must carry the request through, and
    only the second can be asked to transcribe one.
    """
    stem = Path(name).stem.lower()
    parts = [part for part in stem[len(POSITIVE_PREFIX) :].split("_") if part]
    # The greeting ("hey" / "ok") plus the name, in whatever spelling the file
    # uses. Anything beyond that is the request.
    return len(parts) <= 2


def verdict(hits: int, total: int, kind: str) -> str:
    """One line per partition, worded for what the partition is asking.

    Restating both halves as "hits" is how a false-accept run reads as a success;
    the recorded Q2 numbers name each column for the same reason.
    """
    if total == 0:
        return "no clips"
    if kind == "negative":
        return f"{hits} false accept{'s' if hits != 1 else ''} / {total}"
    return f"{hits} / {total} hit{'s' if hits != 1 else ''}"


# --------------------------------------------------------------------------
# Stages
# --------------------------------------------------------------------------


@dataclass
class Check:
    """One assertion and its outcome. `detail` is what makes it actionable."""

    name: str
    ok: bool
    detail: str = ""
    #: `skip` rather than `ok` when the checkout cannot answer the question at
    #: all. `agent/wake/**` is gitignored, so a clean clone has no model and a
    #: report claiming it passed would be claiming something untrue.
    skipped: bool = False


@dataclass
class Report:
    checks: list[Check] = field(default_factory=list)

    def add(self, name: str, ok: bool, detail: str = "", skipped: bool = False) -> None:
        self.checks.append(Check(name=name, ok=ok, detail=detail, skipped=skipped))

    @property
    def failed(self) -> list[Check]:
        return [check for check in self.checks if not check.ok and not check.skipped]

    @property
    def skipped(self) -> list[Check]:
        return [check for check in self.checks if check.skipped]

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": not self.failed,
            "checks": [
                {"name": c.name, "ok": c.ok, "detail": c.detail, "skipped": c.skipped}
                for c in self.checks
            ],
            "failed": len(self.failed),
            "skipped": len(self.skipped),
        }


def stage_config(report: Report) -> float:
    """Everything that can be wrong without loading a model.

    Returns the threshold to measure at.
    """
    model = probe.model_dir()
    report.add(
        "wake model is vendored",
        model is not None,
        f"{model.parent.name}/{model.name}" if model is not None
        else "agent/wake/** is ignored; see agent/wake/README.md",
        skipped=model is None,
    )
    asr_ready = (ASR_DIR / "tokens.txt").is_file()
    report.add(
        "offline transcription model is vendored",
        asr_ready,
        ASR_DIR.name if asr_ready else "no capture can be transcribed without it",
        skipped=not asr_ready,
    )

    if probe.KEYWORDS_FILE.is_file():
        phrases = keyword_phrases(probe.KEYWORDS_FILE)
        report.add(
            "keyword file decodes to words",
            bool(phrases),
            f"{probe.KEYWORDS_FILE.name}: {', '.join(phrases) or 'nothing'}",
        )
        report.add(
            "the listener answers to the advertised phrases",
            phrase_structure_matches(phrases, EXPECTED_PHRASES),
            f"listening for {', '.join(phrases) or 'nothing'}"
            f" | the settings page says {', '.join(EXPECTED_PHRASES)}"
            " (the file spells the name by sound, so this compares structure)",
        )
    else:
        report.add(
            "keyword file is present",
            False,
            f"{probe.KEYWORDS_FILE} is missing",
        )

    configured = probe.document_threshold()
    threshold = configured if configured is not None else probe.DEFAULT_THRESHOLD
    report.add(
        "threshold resolves",
        True,
        f"{threshold} (from the saved document)"
        if configured is not None
        else f"{threshold} (no saved document sets one; this is the shipping default)",
    )

    # The gate and the engine are both silent, and a muted gate is the answer to
    # "she ignored me" that no amount of engine tuning can find. It is reported
    # rather than asserted: a muted gate during a live session is correct.
    gate = probe.read_gate(probe.status_path(), _now_ms())
    if gate.state == "unknown":
        report.add(
            "wake gate",
            True,
            "unknown - no mirror yet, so nothing has muted her since it was written",
        )
    else:
        age = f"{gate.age_seconds:.0f}s ago" if gate.age_seconds is not None else "unknown time"
        report.add(
            "wake gate",
            not gate.muted,
            f"{'MUTED by a live session' if gate.muted else 'listening'} ({age})"
            + (f", reason: {gate.reason}" if gate.muted and gate.reason else "")
            + (" - a wake right now would be dropped by the gate, not the engine" if gate.muted else ""),
            skipped=gate.muted,
        )

    clips = collect_clips()
    kinds = [clip[1] for clip in clips]
    report.add(
        "bundled clips are classified",
        bool(clips) and "unclassified" not in kinds,
        f"{kinds.count('positive')} positive, {kinds.count('negative')} negative"
        + (f", {kinds.count('unclassified')} unclassified" if "unclassified" in kinds else ""),
        skipped=not clips,
    )
    return threshold


def stage_engine(report: Report, threshold: float) -> None:
    """Every bundled clip, against the expectation in its own name.

    Two details make the partition honest rather than convenient:

    - **Each clip is measured against the keywords file it was recorded for.**
      `pos_hey_say-ree*` is evidence for the historical list and
      `pos_hey_sayuri*` for the one she ships with; measuring either against the
      other reports a working engine as broken.
    - **Every clip gets a short tail of silence.** The listener's stream never
      ends at the phrase, and a clip that does ends before the spotter has the
      frames that complete the keyword — which is why `pos_hey_sayuri.wav` looked
      like a miss while the same phrase with a request after it hit.
    """
    clips = collect_clips()
    if not clips:
        report.add("clips exist", False, f"{CLIPS_DIR} holds no pos_/neg_ clips")
        return
    model = probe.model_dir()
    if model is None or not probe.KEYWORDS_FILE.is_file():
        report.add(
            "engine can run",
            False,
            "the model or the keywords file is missing",
            skipped=True,
        )
        return

    files = {probe.KEYWORDS_FILE.name: probe.KEYWORDS_FILE}
    if HISTORICAL_KEYWORDS.is_file():
        files[HISTORICAL_KEYWORDS.name] = HISTORICAL_KEYWORDS
    try:
        spotters = {
            name: probe.build_spotter(model, threshold, path) for name, path in files.items()
        }
    except Exception as exc:  # noqa: BLE001 - a construction failure is the report
        report.add("engine starts", False, f"{type(exc).__name__}: {exc}")
        return
    report.add(
        "engine starts",
        True,
        f"{model.name} @ threshold {threshold}, {len(spotters)} keyword file"
        + ("s" if len(spotters) != 1 else ""),
    )

    positives: list[tuple[Path, str]] = []
    negatives: list[tuple[Path, str]] = []
    for path, kind in clips:
        try:
            audio = with_tail(probe.read_clip(path))
        except Exception as exc:  # noqa: BLE001 - an unreadable clip is the report
            report.add(f"reads {path.name}", False, f"{type(exc).__name__}: {exc}")
            continue
        keywords = keywords_for(path.name)
        spotter = spotters.get(keywords.name)
        if spotter is None:
            report.add(
                f"keywords for {path.name}",
                False,
                f"{keywords.name} is missing, so this clip cannot be judged",
                skipped=True,
            )
            continue
        result = probe.detect(spotter, audio)
        heard = result.heard or "-"
        if kind == "negative":
            negatives.append((path, heard))
        elif kind == "positive":
            positives.append((path, heard))

    for path, heard in positives:
        report.add(
            f"triggers: {path.name}",
            heard != "-",
            f"heard {heard}" if heard != "-" else "the engine did not hear the phrase",
        )
    for path, heard in negatives:
        report.add(
            f"ignores: {path.name}",
            heard == "-",
            "ignored, as it should be" if heard == "-" else f"FALSE ACCEPT, heard {heard}",
        )

    for keywords in files:
        owned = [heard for path, heard in positives if keywords_for(path.name).name == keywords]
        if owned:
            report.add(
                f"positives for {keywords}",
                True,
                verdict(sum(1 for heard in owned if heard != "-"), len(owned), "positive"),
            )
    report.add(
        "negatives",
        True,
        verdict(sum(1 for _, heard in negatives if heard != "-"), len(negatives), "negative"),
    )

    # The premise the strip rests on, not the strip itself: the capture carries
    # the wake phrase *and* the request, so removing the former must leave the
    # latter. Only a clip belonging to the *runtime* file can test that, and only
    # one clip needs to, because transcription is the slow part of this stage.
    carriers = [
        path
        for path, _ in positives
        if not bare_wake(path.name) and keywords_for(path.name).name == probe.KEYWORDS_FILE.name
    ]
    if not carriers:
        report.add(
            "a request-carrying clip exists",
            False,
            "no positive for the runtime keywords file carries a request",
            skipped=True,
        )
        return
    if not (ASR_DIR / "tokens.txt").is_file():
        report.add(
            "capture transcribes",
            False,
            "the offline transcription model is not present",
            skipped=True,
        )
        return

    path = carriers[0]
    try:
        text = transcribe(probe.read_clip(path))
    except Exception as exc:  # noqa: BLE001
        report.add(f"transcribes {path.name}", False, f"{type(exc).__name__}: {exc}")
        return
    words = text.lower()
    wanted = request_words(path.name)
    kept = [word for word in wanted if word in words]
    # At least one significant word, not all of them. A recogniser mishearing one
    # word ("what's" as "read") is the recogniser's limit and says nothing about
    # the strip; what the strip depends on is that the capture holds a request at
    # all, and a transcript that is only the wake phrase is the failure.
    report.add(
        f"transcribes {path.name}",
        bool(kept),
        f"heard {text!r}"
        + (
            f" - kept {', '.join(kept)} of {', '.join(wanted)}"
            if kept
            else f" - none of {', '.join(wanted)} survived"
        ),
    )


def stage_audio(report: Report, threshold: float, mic: int, seconds: float) -> None:
    """One take from a real device. Opt-in, because it opens one."""
    try:
        audio = probe.record(mic, seconds)
    except Exception as exc:  # noqa: BLE001 - a device error is the report
        report.add("microphone opens", False, f"device {mic}: {type(exc).__name__}: {exc}")
        return
    report.add("microphone opens", True, f"device {mic}, {seconds:g}s")
    model = probe.model_dir()
    if model is None:
        report.add("engine can run", False, "the model is missing", skipped=True)
        return
    try:
        spotter = probe.build_spotter(model, threshold)
    except Exception as exc:  # noqa: BLE001
        report.add("engine starts", False, f"{type(exc).__name__}: {exc}")
        return
    result = probe.detect(spotter, audio)
    report.add(
        "microphone take triggers",
        result.heard is not None,
        f"heard {result.heard} after {result.latency_seconds:.2f}s"
        if result.heard
        else "no wake phrase in this take (say it again, or check the gate above)",
    )


# --------------------------------------------------------------------------
# Small plumbing
# --------------------------------------------------------------------------


def _now_ms() -> float:
    return time.time() * 1000.0


def collect_clips() -> list[tuple[Path, str]]:
    """The bundled clips, paired with what their filenames say they are."""
    if not CLIPS_DIR.is_dir():
        return []
    return [
        (path, classify_clip(path.name))
        for path in sorted(CLIPS_DIR.glob("*.wav"))
        if classify_clip(path.name) != "unclassified"
    ]


def request_words(name: str) -> list[str]:
    """The words a request-carrying clip is named for, spelling folded.

    "pos_hey_say-ree_whats_the_weather" -> `["whats", "weather"]`. Only
    significant words: `the` and `some` are in the name because they are in the
    sentence, and they are also the words an ASR is free to drop.
    """
    stem = Path(name).stem.lower()
    parts = [part for part in stem[len(POSITIVE_PREFIX) :].split("_") if part][2:]
    return [part for part in parts if part not in ("a", "the", "some", "please")]


def transcribe(audio) -> str:
    """The captured utterance as text, with the model the listener loads."""
    import sherpa_onnx

    recognizer = sherpa_onnx.OfflineRecognizer.from_transducer(
        encoder=str(ASR_DIR / "encoder-epoch-99-avg-1.int8.onnx"),
        decoder=str(ASR_DIR / "decoder-epoch-99-avg-1.int8.onnx"),
        joiner=str(ASR_DIR / "joiner-epoch-99-avg-1.int8.onnx"),
        tokens=str(ASR_DIR / "tokens.txt"),
        num_threads=2,
    )
    stream = recognizer.create_stream()
    stream.accept_waveform(probe.SAMPLE_RATE, audio)
    recognizer.decode_stream(stream)
    return str(stream.result.text).strip()


def resolve_stage(stage: str) -> str:
    """Normalise a `--stage` value, refusing anything that is not a stage.

    `argparse` already constrains the choices; this is the same rule in one place
    so a test can assert an alias resolves rather than only that a flag parses.
    """
    name = ALIASES.get(stage, stage)
    if name not in STAGES:
        raise ValueError(f"Unknown stage: {stage}")
    return name


# --------------------------------------------------------------------------
# Reporting
# --------------------------------------------------------------------------


def render(report: Report, stage: str) -> str:
    lines = ["wake smoke test", "=" * 15, f"stage: {stage}", ""]
    width = max((len(check.name) for check in report.checks), default=10)
    for check in report.checks:
        mark = "skip" if check.skipped else ("ok  " if check.ok else "FAIL")
        lines.append(f"  [{mark}] {check.name.ljust(width)}  {check.detail}")
    lines.append("")
    if report.failed:
        lines.append(f"{len(report.failed)} FAILED")
        for check in report.failed:
            lines.append(f"  - {check.name}: {check.detail}")
    else:
        passed = len(report.checks) - len(report.skipped)
        lines.append(f"{passed} passed, {len(report.skipped)} skipped, 0 failed")
    lines.append("")
    lines.append("The wake-phrase strip is wake.rs's, and `cargo test --lib wake::` is")
    lines.append("its authority -- nothing here re-implements it.")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Does the shipped wake path work, without saying anything into it?",
    )
    parser.add_argument(
        "--stage",
        default="engine",
        choices=(*STAGES, *ALIASES),
        help="how far to go. 'config' loads no model and opens no device; "
        "'engine' runs the bundled clips; 'audio' records from --mic.",
    )
    parser.add_argument("--threshold", type=float, help="measure at this threshold instead")
    parser.add_argument("--mic", type=int, default=None, help="input device for --stage audio")
    parser.add_argument("--seconds", type=float, default=3.5, help="recording length")
    parser.add_argument("--json", action="store_true", help="machine-readable output")
    args = parser.parse_args(argv)

    stage = resolve_stage(args.stage)
    reached = STAGES.index(stage)
    report = Report()

    threshold = stage_config(report)

    if reached >= STAGES.index("engine"):
        stage_engine(report, args.threshold if args.threshold is not None else threshold)

    if reached >= STAGES.index("audio"):
        if args.mic is None:
            report.add(
                "microphone",
                False,
                "--stage audio needs --mic; nothing was recorded",
                skipped=True,
            )
        else:
            stage_audio(
                report,
                args.threshold if args.threshold is not None else threshold,
                args.mic,
                args.seconds,
            )

    if args.json:
        print(json.dumps(report.to_dict(), indent=2, ensure_ascii=False))
    else:
        print(render(report, stage))
    return 1 if report.failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
