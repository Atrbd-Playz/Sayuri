# `agent/wake/` — vendored wake assets

Everything in here except the two `keywords_*.txt` files and this README is
**downloaded, not written**, and is therefore gitignored. See the
`agent/wake/**` rules in the repository `.gitignore`.

About 200 MB total. A `git add -A` would otherwise have put all of it into
history in one commit.

## What is tracked, and why those two

| File | Why it is in git |
| --- | --- |
| `keywords_sayuri.txt` | **Historical, and what the Q2 benches measure.** `▁HE Y ▁SAY ▁RE E` / `▁O K ▁SAY ▁RE E` — the list `q2_piper_vmicro_bench.txt` names and its recorded run reports. `q2_piper_vmicro_bench.py` and `wake_real_test.py` point here so a re-run reproduces those numbers. |
| `keywords_actual_voice.txt` | **Current runtime selection (2026-11-20).** `▁HE Y ▁SAY ▁YOU` / `▁O K ▁SAY ▁YOU`, the voice-tuned list that detects the user's own saved sample. `wake.rs::KEYWORDS_FILE` loads this one. |

A keywords file holds **model tokens**, not words, so it cannot be generated
from a phrase list without a grapheme-to-phoneme step. It is therefore one named
file that the code loads — `wake.rs::KEYWORDS_FILE` — rather than something the
settings screen's phrases select.

**Which one is current was decided by measurement, and the record is not
one-sided.** "Hey Sayu" tokenises to `▁HE Y ▁SAY ▁YOU`, literally the English
words "hey say you", and that spelling recorded **218 false accepts** in stress
replay against ordinary speech (Q2). Against that, on 2026-11-20 the user
clarified the target as the Japanese "Sayuri" rather than "say-ree" and asked
for the voice-tuned list, which is the one that detects their own saved voice
sample — so `keywords_actual_voice.txt` is what the app loads today, and the
218 figure stays on the record as what the trade-off cost. The full account,
including the physical-microphone re-run that would settle it, is in
`docs/phase-1-pre-flight.md`, Q2.

## What is not tracked

| Directory | Size | What it is |
| --- | --- | --- |
| `sherpa-kws/` | 19 MB | The keyword-spotting model, `sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01`, int8. |
| `asr-offline/` | 26 MB | The offline transcription model, `sherpa-onnx-zipformer-small-en-2023-06-26`, int8 — encoder / decoder / joiner / tokens. |
| `piper/` | 37 MB | The Piper TTS runtime (binary plus `espeak-ng-data`). Used only to synthesise the bench corpus. |
| `piper-voices/` | 115 MB | `en_US-ryan-high.onnx` and its JSON. Bench only. |
| `clips/` | 1.6 MB | 15 reference WAVs: the positive and negative corpus for the Q2 bench, plus `pronounce_test/`. |
| `asr/` | 0 | Empty; left behind by an earlier layout. |

The first two are what `wake.rs` loads at runtime. The last three exist for
`agent/q2_piper_vmicro_bench.py` and `agent/wake_real_test.py` and are not on
any path the app runs.

### A clip's prefix is its expectation

`pos_` means "the detector must fire", `neg_` means "it must not", and
`agent/wake_smoke.py` reads that from the name. Three rules, each of which came
from a clip that was wrong:

- **A clip belongs to one pronunciation.** `pos_hey_say-ree*` is evidence for the
  historical `keywords_sayuri.txt` and `pos_hey_sayuri*` for the runtime
  `keywords_actual_voice.txt`. Neither file detects the other's clips, and that
  is the whole point of having replaced one with the other — so a clip measured
  against the wrong file reports a working engine as broken.
- **A clip whose own audio does not say the phrase is a negative, not a
  positive.** `neg_ok_corri_play_some_music.wav` was `pos_` until it was
  measured: its TTS voice reads "Sayuri" as "corri", so no file detects it and it
  was a permanently red line in a test about the engine. Transcribe a doubtful
  clip (`agent/wake_probe.py --file …`) before deciding which prefix it
  deserves. `pos_` is a claim, and a wrong claim is worse than a missing clip.
- **A bare phrase needs the audio that follows it.** Every clip is measured with
  half a second of silence appended, because the live stream never ends at the
  phrase and `pos_hey_sayuri.wav` does. Without the pad the spotter never sees
  the frames that complete the keyword.

## Fetching them

```powershell
# Keyword-spotting model (wake.rs::model_dir)
#   https://www.modelscope.cn/pkufool/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.git
#   or the sherpa-onnx release tarball of the same name.
#   Lands in agent/wake/sherpa-kws/<model>/ and must contain
#   encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx, the matching decoder
#   and joiner, and tokens.txt.

# Offline transcription model (wake.rs::asr_model_dir)
#   sherpa-onnx-zipformer-small-en-2023-06-26, int8.
#   Lands in agent/wake/asr-offline/ as encoder/decoder/joiner-epoch-99-avg-1
#   .int8.onnx plus tokens.txt.

# Piper and its voice are needed only to re-run the Q2 bench.
```

`LUMINE_WAKE_MODEL_DIR` overrides the keyword-spotting model directory, and
`wake.rs::wake_asset_root` walks up from the running executable before falling
back to the source tree this was compiled from — so neither a dev build nor a
release build depends on the repository being where the compiler saw it.

## Behaviour without them

The wake tests in `wake.rs` resolve these paths at runtime and **skip** when an
asset is absent, printing which one. An asset this repository deliberately
chooses not to commit cannot be a regression, and a suite that goes red on a
clean checkout teaches people to ignore it. `cargo test` is green either way.
