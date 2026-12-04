"""The parts of the wake smoke test that can be wrong without audio.

The smoke test's whole value is that its expectations are attached to something:
`pos_` means "must trigger", `neg_` means "must not", and a keywords file decodes
to words. When one of those readers is broken, the report is worse than useless —
it says a working engine failed, or it says nothing ran when everything did.

Nothing here loads a model, opens a device, or requires `agent/wake/**` to be
present: a clean clone has no assets and this suite still has to pass.
"""

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from agent import wake_smoke

REPO_ROOT = Path(__file__).resolve().parents[2]


class WordsOfLineTests(unittest.TestCase):
    def test_a_sentencepiece_line_becomes_the_words_it_encodes(self):
        # `▁` opens a word; the tokens after it continue it. Reading this as four
        # words is the mistake that makes a keywords file look like a phrase.
        self.assertEqual(wake_smoke.words_of_line("▁HE Y ▁SAY ▁YOU"), ["HEY", "SAY", "YOU"])

    def test_a_single_word_split_across_tokens_is_joined(self):
        self.assertEqual(wake_smoke.words_of_line("▁SAY ▁RE E"), ["SAY", "REE"])

    def test_a_line_with_no_word_marker_still_produces_one_word(self):
        self.assertEqual(wake_smoke.words_of_line("HELLO"), ["HELLO"])

    def test_blank_input_produces_nothing(self):
        self.assertEqual(wake_smoke.words_of_line("   "), [])


class KeywordPhrasesTests(unittest.TestCase):
    def _write(self, body: str) -> Path:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        path = Path(directory.name) / "keywords.txt"
        path.write_text(body, encoding="utf-8")
        return path

    def test_comments_and_blank_lines_do_not_become_phrases(self):
        path = self._write("# a note\n\n▁HE Y ▁SAY ▁YOU\n")
        self.assertEqual(wake_smoke.keyword_phrases(path), ["hey say you"])

    def test_every_entry_is_reported_in_lowercase_words(self):
        path = self._write("▁HE Y ▁SAY ▁YOU\n▁O K ▁SAY ▁YOU\n")
        self.assertEqual(wake_smoke.keyword_phrases(path), ["hey say you", "ok say you"])

    def test_a_missing_file_is_empty_rather_than_an_error(self):
        self.assertEqual(wake_smoke.keyword_phrases(Path("does-not-exist.txt")), [])


class ClassifyClipTests(unittest.TestCase):
    def test_the_prefix_is_the_expectation(self):
        self.assertEqual(wake_smoke.classify_clip("pos_hey_sayuri.wav"), "positive")
        self.assertEqual(wake_smoke.classify_clip("neg_hey_siri_set_a_timer.wav"), "negative")

    def test_anything_else_is_unclassified_rather_than_guessed(self):
        # A clip with no prefix would otherwise have to be counted on one side of
        # a false-accept measurement, which is how a negative gets reported as a
        # missed positive.
        self.assertEqual(wake_smoke.classify_clip("Hey_Sayuri.wav"), "unclassified")
        self.assertEqual(wake_smoke.classify_clip("pronounce_test.wav"), "unclassified")


class BareWakeTests(unittest.TestCase):
    def test_the_phrase_alone_is_a_bare_wake(self):
        self.assertTrue(wake_smoke.bare_wake("pos_hey_sayuri.wav"))
        self.assertTrue(wake_smoke.bare_wake("pos_ok_say-ree.wav"))

    def test_words_after_the_phrase_are_a_request(self):
        self.assertFalse(wake_smoke.bare_wake("pos_hey_say-ree_play_some_music.wav"))
        self.assertFalse(wake_smoke.bare_wake("pos_hey_sayuri_whats_the_weather.wav"))


class RequestWordsTests(unittest.TestCase):
    def test_the_request_is_named_by_its_significant_words(self):
        self.assertEqual(
            wake_smoke.request_words("pos_hey_say-ree_whats_the_weather.wav"),
            ["whats", "weather"],
        )

    def test_filler_words_the_asr_may_drop_are_not_asserted(self):
        self.assertEqual(
            wake_smoke.request_words("pos_ok_sayuri_play_some_music.wav"),
            ["play", "music"],
        )

    def test_a_bare_wake_has_no_request_words(self):
        self.assertEqual(wake_smoke.request_words("pos_hey_sayuri.wav"), [])


class VerdictTests(unittest.TestCase):
    def test_a_negative_partition_is_worded_as_false_accepts(self):
        self.assertEqual(wake_smoke.verdict(0, 6, "negative"), "0 false accepts / 6")
        self.assertEqual(wake_smoke.verdict(1, 6, "negative"), "1 false accept / 6")

    def test_a_positive_partition_is_worded_as_hits(self):
        self.assertEqual(wake_smoke.verdict(4, 4, "positive"), "4 / 4 hits")
        self.assertEqual(wake_smoke.verdict(1, 4, "positive"), "1 / 4 hit")

    def test_no_clips_says_so_rather_than_reading_as_a_pass_or_a_failure(self):
        self.assertEqual(wake_smoke.verdict(0, 0, "positive"), "no clips")


class ResolveStageTests(unittest.TestCase):
    def test_the_aliases_resolve_to_real_stages(self):
        self.assertEqual(wake_smoke.resolve_stage("safe"), "config")
        self.assertEqual(wake_smoke.resolve_stage("read-only"), "config")
        self.assertEqual(wake_smoke.resolve_stage("full"), "audio")

    def test_a_stage_name_is_itself(self):
        for stage in wake_smoke.STAGES:
            self.assertEqual(wake_smoke.resolve_stage(stage), stage)

    def test_an_unknown_stage_is_refused(self):
        with self.assertRaises(ValueError):
            wake_smoke.resolve_stage("everything")


class ReportTests(unittest.TestCase):
    def test_a_skip_is_not_a_failure(self):
        report = wake_smoke.Report()
        report.add("model", False, "not vendored", skipped=True)
        self.assertEqual(report.failed, [])
        self.assertTrue(report.to_dict()["ok"])

    def test_a_real_failure_is_counted_and_rendered(self):
        report = wake_smoke.Report()
        report.add("engine starts", False, "cannot load")
        self.assertEqual(len(report.failed), 1)
        self.assertFalse(report.to_dict()["ok"])
        rendered = wake_smoke.render(report, "engine")
        self.assertIn("1 FAILED", rendered)
        self.assertIn("cannot load", rendered)

    def test_an_empty_report_is_a_pass_with_no_checks(self):
        rendered = wake_smoke.render(wake_smoke.Report(), "config")
        self.assertIn("0 passed, 0 skipped, 0 failed", rendered)


class PhraseStructureTests(unittest.TestCase):
    def test_the_shipped_pair_matches_the_advertised_phrases(self):
        # The keywords file spells the name by sound; the page spells it as a
        # word. Only the structure can be compared, and it does match.
        self.assertTrue(
            wake_smoke.phrase_structure_matches(["hey say you", "ok say you"], wake_smoke.EXPECTED_PHRASES)
        )

    def test_a_missing_entry_is_a_mismatch(self):
        self.assertFalse(
            wake_smoke.phrase_structure_matches(["hey say you"], wake_smoke.EXPECTED_PHRASES)
        )

    def test_a_different_greeting_is_a_mismatch(self):
        # "hi say you" is not "hey say you": a greeting swapped in the file is a
        # phrase she no longer answers to, and the page still promises it.
        self.assertFalse(
            wake_smoke.phrase_structure_matches(["hi say you", "ok say you"], wake_smoke.EXPECTED_PHRASES)
        )

    def test_two_different_names_are_a_mismatch(self):
        # One file, one name. Two tails means an entry was added for a different
        # name and the count check alone would have accepted it.
        self.assertFalse(
            wake_smoke.phrase_structure_matches(
                ["hey say you", "ok say ree"], wake_smoke.EXPECTED_PHRASES
            )
        )

    def test_nothing_at_all_is_a_mismatch(self):
        self.assertFalse(wake_smoke.phrase_structure_matches([], wake_smoke.EXPECTED_PHRASES))


class KeywordsForTests(unittest.TestCase):
    def test_the_historical_spelling_belongs_to_the_historical_file(self):
        for name in ("pos_hey_say-ree.wav", "pos_ok_sayree.wav", "pos_hey_sairee_x.wav"):
            self.assertEqual(wake_smoke.keywords_for(name), wake_smoke.HISTORICAL_KEYWORDS, name)

    def test_the_shipped_spelling_belongs_to_the_shipped_file(self):
        self.assertEqual(
            wake_smoke.keywords_for("pos_hey_sayuri_whats_the_weather.wav"),
            wake_smoke.probe.KEYWORDS_FILE,
        )

    def test_a_negative_belongs_to_the_file_that_ships(self):
        # A negative is a claim about what she must not wake to, and only the
        # loaded file can make that claim.
        self.assertEqual(
            wake_smoke.keywords_for("neg_hey_siri_set_a_timer.wav"),
            wake_smoke.probe.KEYWORDS_FILE,
        )


class WithTailTests(unittest.TestCase):
    def test_the_tail_is_silence_appended_after_the_clip(self):
        import numpy as np

        audio = np.ones(1600, dtype=np.float32)
        padded = wake_smoke.with_tail(audio)
        self.assertEqual(
            len(padded), len(audio) + int(wake_smoke.TAIL_SECONDS * wake_smoke.probe.SAMPLE_RATE)
        )
        self.assertTrue(np.array_equal(padded[: len(audio)], audio))
        self.assertFalse(np.any(padded[len(audio) :]))


class ImportShapeTests(unittest.TestCase):
    def test_importing_the_smoke_test_does_not_load_the_engine(self):
        # The config stage has to work on a machine with no model assets, which
        # means `sherpa_onnx` and `numpy` may not be imported at module load.
        # They are brought in by `build_spotter`/`transcribe`, not by the module.
        # A child process, because another test module may already have imported
        # the engine into this one.
        code = "import sys; import agent.wake_smoke; print('sherpa_onnx' in sys.modules)"
        result = subprocess.run(
            [sys.executable, "-c", code],
            capture_output=True,
            text=True,
            cwd=str(REPO_ROOT),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "False")
