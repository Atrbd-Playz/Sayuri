"""The parts of the wake probe that can be wrong without a microphone.

The probe's job is to be believed: a threshold sweep that reports "0/4 hits"
because a typo set the gate to 1.5, or a gate line that reads a missing mirror
as "she is listening", sends someone to re-tune an engine that was fine. These
tests pin the parsing, the gate's three-valued answer, and the fact that the
module does not drag the engine in at import time — which is what lets it print
the configuration on a machine with no model assets at all.
"""

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from agent import wake_probe


class ParseThresholdsTests(unittest.TestCase):
    def test_a_plain_list_is_read_in_order(self):
        self.assertEqual(wake_probe.parse_thresholds("0.05,0.1,0.2"), [0.05, 0.1, 0.2])

    def test_whitespace_and_trailing_commas_are_ignored(self):
        self.assertEqual(wake_probe.parse_thresholds(" 0.05 , ,0.25 ,"), [0.05, 0.25])

    def test_a_repeat_collapses_rather_than_sweeping_twice(self):
        self.assertEqual(wake_probe.parse_thresholds("0.1,0.1"), [0.1])

    def test_out_of_range_is_refused(self):
        # A gate of 1.5 never opens and a gate of -1 always does; either one
        # would be reported as an engine verdict.
        with self.assertRaises(ValueError):
            wake_probe.parse_thresholds("1.5")
        with self.assertRaises(ValueError):
            wake_probe.parse_thresholds("-0.1")

    def test_nothing_at_all_is_refused(self):
        with self.assertRaises(ValueError):
            wake_probe.parse_thresholds(" , ")

    def test_a_non_number_is_refused(self):
        with self.assertRaises(ValueError):
            wake_probe.parse_thresholds("high")


class ReadGateTests(unittest.TestCase):
    def _write(self, payload) -> Path:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = Path(directory.name) / wake_probe.STATUS_FILENAME
        path.write_text(json.dumps(payload), encoding="utf-8")
        return path

    def test_no_path_is_unknown_not_clean(self):
        status = wake_probe.read_gate(None, now_ms=1_000_000.0)
        self.assertEqual(status.state, "unknown")
        self.assertFalse(status.muted)
        self.assertIsNone(status.path)

    def test_a_missing_file_is_unknown(self):
        status = wake_probe.read_gate(Path("does-not-exist.json"), now_ms=1_000_000.0)
        self.assertEqual(status.state, "unknown")

    def test_unparseable_json_is_unknown(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = Path(directory.name) / wake_probe.STATUS_FILENAME
        path.write_text("{not json", encoding="utf-8")
        self.assertEqual(wake_probe.read_gate(path, now_ms=0.0).state, "unknown")

    def test_a_missing_suppressed_field_is_unknown(self):
        # "absent" must not read as "false": the two mean different things.
        status = wake_probe.read_gate(self._write({"reason": "x"}), now_ms=0.0)
        self.assertEqual(status.state, "unknown")

    def test_a_muted_gate_carries_its_reason_and_age(self):
        path = self._write(
            {"suppressed": True, "reason": "voice session active", "updatedAtMs": 1_000_000}
        )
        status = wake_probe.read_gate(path, now_ms=1_012_500.0)
        self.assertEqual(status.state, "muted")
        self.assertTrue(status.muted)
        self.assertEqual(status.reason, "voice session active")
        self.assertAlmostEqual(status.age_seconds, 12.5)

    def test_a_clean_gate_is_not_muted(self):
        path = self._write({"suppressed": False, "reason": "", "updatedAtMs": 5})
        status = wake_probe.read_gate(path, now_ms=5_000.0)
        self.assertEqual(status.state, "clean")
        self.assertFalse(status.muted)
        self.assertEqual(status.reason, "")

    def test_clock_skew_never_produces_a_negative_age(self):
        path = self._write({"suppressed": True, "reason": "r", "updatedAtMs": 9_000})
        status = wake_probe.read_gate(path, now_ms=8_000.0)
        self.assertEqual(status.age_seconds, 0.0)

    def test_an_absent_timestamp_is_no_age_rather_than_zero(self):
        path = self._write({"suppressed": True, "reason": "r"})
        self.assertIsNone(wake_probe.read_gate(path, now_ms=1_000.0).age_seconds)


class SweepVerdictTests(unittest.TestCase):
    def test_a_positive_sweep_counts_hits(self):
        self.assertEqual(wake_probe.sweep_verdict(4, 4, "positive"), "4 / 4 hits")

    def test_a_negative_sweep_names_false_accepts(self):
        # The whole point of the column: a false accept sweep that said
        # "2 / 40 hits" would read as a partial success.
        self.assertEqual(wake_probe.sweep_verdict(2, 40, "negative"), "2 false accepts / 40")

    def test_one_false_accept_is_singular(self):
        self.assertEqual(wake_probe.sweep_verdict(1, 40, "negative"), "1 false accept / 40")

    def test_an_unlabelled_sweep_states_what_it_counted(self):
        self.assertEqual(wake_probe.sweep_verdict(3, 5, "none"), "3 detected / 5")

    def test_an_empty_set_says_so(self):
        self.assertEqual(wake_probe.sweep_verdict(0, 0, "positive"), "no clips")


class ModelResolutionTests(unittest.TestCase):
    """The probe must find the engine, or every measurement is a lie.

    The first version hard-coded `agent/wake/<model>` while the assets live one
    level down in `agent/wake/sherpa-kws/<model>`, so the probe reported "the
    model is not present" on a machine that had it. A tool that cannot find the
    engine reports a healthy engine as missing, which is the one failure a probe
    cannot afford.
    """

    def _tree(self, names: dict[str, list[str]]) -> Path:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        for name, files in names.items():
            model = root / name
            model.mkdir()
            for filename in files:
                (model / filename).write_bytes(b"")
        return root

    def test_a_complete_model_is_found(self):
        root = self._tree({"model-a": list(wake_probe.MODEL_FILES)})
        self.assertEqual(wake_probe.resolve_model_dir([root]), root / "model-a")

    def test_an_incomplete_directory_is_not_a_model(self):
        # Missing `tokens.txt` is not a model, and treating it as one moves the
        # failure to the engine constructor, where it reads as a broken build.
        files = [name for name in wake_probe.MODEL_FILES if name != "tokens.txt"]
        root = self._tree({"model-a": files})
        self.assertIsNone(wake_probe.resolve_model_dir([root]))

    def test_the_first_root_with_a_model_wins(self):
        first = self._tree({})
        second = self._tree({"model-b": list(wake_probe.MODEL_FILES)})
        self.assertEqual(wake_probe.resolve_model_dir([first, second]), second / "model-b")

    def test_no_roots_means_no_model_rather_than_an_error(self):
        self.assertIsNone(wake_probe.resolve_model_dir([]))
        self.assertIsNone(wake_probe.resolve_model_dir([Path("does-not-exist")]))

    def test_the_override_directory_is_honoured(self):
        root = self._tree({"model-c": list(wake_probe.MODEL_FILES)})
        with mock.patch.dict("os.environ", {"LUMINE_WAKE_MODEL_DIR": str(root)}):
            self.assertEqual(wake_probe.model_dir(), root / "model-c")

    def test_this_checkout_resolves_a_model_or_has_none(self):
        # `agent/wake/**` is gitignored, so a clean clone has nothing; when the
        # assets are here, the resolution must find them.
        model = wake_probe.model_dir()
        if model is None:
            self.skipTest("no wake model assets in this checkout")
        self.assertTrue(model.name.startswith("sherpa-onnx-kws"))


class KeywordFileTests(unittest.TestCase):
    def test_the_probe_reads_the_listeners_file(self):
        # `wake.rs::KEYWORDS_FILE` loads this one; `keywords_sayuri.txt` is the
        # historical list the Q2 benches measured. Tuning against the wrong file
        # produces numbers for a detector nobody ships.
        self.assertEqual(wake_probe.KEYWORDS_FILE.name, "keywords_actual_voice.txt")

    def test_comments_and_blank_lines_are_not_keywords(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = Path(directory.name) / "keywords.txt"
        path.write_text("# a comment\n\n▁HE Y ▁SAY ▁YOU\n▁O K ▁SAY ▁YOU\n", encoding="utf-8")
        self.assertEqual(
            wake_probe.keyword_lines(path),
            ["▁HE Y ▁SAY ▁YOU", "▁O K ▁SAY ▁YOU"],
        )

    def test_a_missing_file_yields_no_keywords(self):
        self.assertEqual(wake_probe.keyword_lines(Path("nope.txt")), [])


class NoEngineAtImportTests(unittest.TestCase):
    def test_the_module_does_not_import_the_engine_or_a_microphone(self):
        # Importing the engine and the audio stack at module level would make the
        # probe unusable for the one thing it must always do — print the
        # configuration and the gate — on a machine with no model assets.
        for name in ("sherpa_onnx", "sounddevice", "soundfile", "numpy"):
            self.assertNotIn(name, vars(wake_probe), f"{name} must be imported lazily")


class MainWithoutAssetsTests(unittest.TestCase):
    def test_it_reports_configuration_without_a_clip_or_a_model(self):
        with mock.patch("builtins.print") as printed:
            exit_code = wake_probe.main(["--json"])
        self.assertEqual(exit_code, 0)
        payload = json.loads(printed.call_args.args[0])
        self.assertEqual(payload["engine"]["keywords"], "keywords_actual_voice.txt")
        self.assertIn(payload["engine"]["boost"], (2.0, 2))
        self.assertEqual(payload["clips"], [])
        self.assertIn(payload["gate"]["state"], {"muted", "clean", "unknown"})


if __name__ == "__main__":
    unittest.main()
