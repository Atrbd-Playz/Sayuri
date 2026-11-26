# Phase 1 pre-flight — Q1 to Q4

**Status:** decisions recorded 15 November 2026; **Q2 amended 18 November 2026**.
Phase 1 implementation was authorised by the user's request to complete it and is
underway; the earlier statement that no implementation code had been written was
true only at this document's original drafting. The wake-to-utterance-to-agent path
and target-machine acceptance criteria remain incomplete.
This document records the four written evaluations required by
[`plans/wave-1-always-on-runtime.md`](plans/wave-1-always-on-runtime.md) §3. It does
not itself assert that the phase's exit criteria have passed.

The questions are [`gap-audit.md`](gap-audit.md) §5 Q1–Q4. Q5–Q12 are deliberately
out of scope here; they are settled by the workstreams that need them.

**Target machine:** Ryzen 5 3400G (4 cores / 8 threads), 5.9 GB RAM, Windows.
Every CPU figure in this document is **a percentage of one logical processor**
(one saturated core = 100%), read from `Process.TotalProcessorTime` across a fixed
window. Every memory figure is **process-tree RSS** (the runtime plus its
WebView2 children), not a single process.

---

## The idle budget this phase agrees to

No number existed anywhere in the vision, roadmap or ADRs, so this document sets
one, from measurement. It is the number acceptance criterion 2 is checked against.

| Component of an idle resident | Measured | Limit |
| --- | --- | --- |
| Runtime process (tray, IPC, telemetry) | 35 MB, 0% CPU | ≤ 45 MB |
| Wake listener (constructed, decoding silence) | 51–58 MB, 3.3–4.2% CPU | ≤ 65 MB, ≤ 5% |
| Island webview (hidden, WebView2 tree) | ≈ 330 MB, 0% CPU | ≤ 340 MB |
| **Idle resident, total** | **≈ 415–425 MB, ≈ 3.5%** | **≤ 450 MB, ≤ 5%** |
| Dashboard window | **not resident** | excluded by definition |

The three component limits sum to the total: the total is the binding constraint,
and a component that grows must be paid for out of another's headroom.

Two definitions that the rest of this document uses:

- **Material share** of the idle budget: a single component above **100 MB RSS or
  1% of one logical processor**.
- **The dashboard is not part of the idle resident.** It is created on demand
  (Q1) and is therefore measured, budgeted and reviewed as an *open* window, not
  as background cost.

A caveat carried into W8: of thirteen wake-listener CPU runs, nine read
**3.3–4.2%** and four earlier ones read **7.3–8.6%** under nominally identical
conditions. The model's decode count is fixed by its 320 ms chunk — 187 decodes
per 60 s in every run that recorded it — so the model's own work cannot vary
between runs; the most likely cause is SMT sibling contention on this 4c/8t
machine, which charges scheduled time without adding work. The excursion did not
reproduce in nine later runs, including one taken immediately after a rebuild.
The budget is set on the typical figure and **W8 must re-measure over a
10-minute window on an otherwise idle machine**; if 7–9% reproduces there, the
budget or the capture cadence is revisited with evidence rather than adjusted
here.

---

## Q1 — Resident process shape

> Gap audit: *the existing Tauri binary with a tray and a hidden window, or a new
> Rust runtime that outlives it? Decided by measurement (R1), not taste.*

### Choice

**The existing Tauri binary is the resident runtime.** ADR-0002 stands. The
binding condition is that **the dashboard window is created on demand and is
never held hidden** — not at boot, not after the user closes it. The island webview
*is* held resident (Q4).

### Measurements

All from release builds, 25–40 s settle then a 30–40 s sample window, harness
`lumine-measure` plus a process-tree sampler. Recorded in `q1_*.txt`.

| Configuration | RSS min/avg/max (MB) | CPU min/avg/max (%) | Notes |
| --- | --- | --- | --- |
| Tray only, no windows | 35 / 35 / 35 | 0 / 0 / 0 | tray ready 31–50 ms, runtime ready 42–52 ms |
| Island webview only, hidden | 359 / 368 / 369 | 0 / 0 / 0 | island built 982 ms from process start; re-show **5.22 ms** |
| Dashboard only, hidden (harness) | 404 / 417 / 422 | 38 / 49.7 / 78 | built 900 ms; re-show **5.09 ms** |
| **Dashboard only, hidden (real `lumine.exe`, rendered)** | **484 / 492 / 501** | **10 / 21.7 / 39** | re-show **7.38 ms** |
| Dashboard only, **visible** (real `lumine.exe`) | 479 / 486 / 493 | 10 / 16.9 / 28 | same order of cost as hidden |
| Island + dashboard together | 621 / 634 / 640 | 21 / 51.5 / 66 | CPU contaminated (see below); RSS usable |
| Island at boot, dashboard created at +10 s | 587 / 596 / 599 | 33 / 52.5 / 73 | **dashboard queued → built in 144 ms** |

**A measurement that was discarded, and why.** An earlier run of the real binary
read 354–361 MB at **0% CPU** and looked like the answer. It was wrong: the
checked-in `target/release/lumine.exe` had `http://localhost:15173` baked in and no
embedded frontend, so it rendered `ERR_CONNECTION_REFUSED` — the run had measured
a dead page, not the dashboard. The binary was rebuilt (`npm run tauri build`,
frontend embedded) and re-measured; that is the 484–501 MB / 21.7% row above.
The invalidated run is kept as `q1_real_lumine_hidden.txt` rather than deleted.

The harness's dashboard CPU figures (38–78%) are **not** used: that page runs the
real React bundle without Tauri's IPC, so it is not the product. The product's own
binary is the authority for dashboard cost, and its RSS is *higher* than the
harness's, so the conclusion does not depend on which is used.

### What the decision rule said, and how it applied

The plan's rule: *if a hidden dashboard webview costs a material share of the idle
budget, the resident runtime becomes its own Rust binary and ADR-0002 is superseded
in writing* — with the stated reason that "a hidden 1280×820 React application at
boot to host a 600px island is exactly the 'permanently open Electron/Tauri
application' the vision refuses."

The hidden dashboard **is** material by any reading: 484–501 MB and 21.7% of a
logical processor, against a 450 MB / 5% total budget. But the rule's premise —
that the resident must hold that window — is false, and measurement is what shows
it:

- **Hiding a webview does not make it cheap.** Visible and hidden cost the same
  (479–493 MB / 16.9% against 484–501 MB / 21.7%). "Start hidden" is not an
  answer; the window has to be *absent*.
- **Creating it on demand costs 144 ms** from a warm resident runtime
  (`late_two`: queued at boot +10 s, built 144 ms later). That is the entire
  price of not holding it, and it is paid only when the user opens the interface.

So the expensive thing the rule exists to prevent is avoidable *inside* ADR-0002,
by not creating the window. A second binary would avoid the same window at the
same cost; it would not avoid a cent of the dashboard's own price, which is paid
whenever the dashboard is open either way. ADR-0002 therefore stands, with the
on-demand window as a measured condition rather than a preference.

### What would have changed it

- On-demand dashboard creation above **1 s** (measured 144 ms) — at that point
  holding it hidden would have become the cheaper of two bad options and the
  process split would have been re-opened.
- The existing binary being unable to start without its declared main window
  (it can: `app.windows` becomes empty and the window is built at runtime).
- Tray-only + wake listener + island exceeding **450 MB / 5%** on their own
  (measured ≈ 415–425 MB / 3.5%) — that would have forced a separate, smaller
  runtime binary regardless of the dashboard.
- Any evidence that a second binary could be *smaller* than the same binary with
  one fewer window. Nothing suggests it: the cost is WebView2 and the model, not
  the process.

### Consequences for W1

`tauri.conf.json`'s `app.windows` array must stop declaring the dashboard, and
`lib.rs` gains create-on-demand and re-show commands. Tray, autostart and the
single-instance guard are unchanged from the plan. A second launch must focus the
existing window, because two wake services on one microphone is a self-wake loop.

**The autostart entry ships consented.** W1.1 asks for an entry under
`HKCU\...\Run`; the implementation that landed wrote it *unconditionally* from
`configure_start_hidden`, so every launch of the app registered it — a program
adding itself to the login list on its first run, with no switch anywhere in the
product to take it back out. It is now `lifecycle.autostart`, default **off**,
validated by `settings/validation.py` at **error** severity for the same reason
`desktop.input` is: the key grants something, so a value it does not recognise
reads as off and the document goes on claiming an entry it never wrote. The
switch is on the Wake screen beside the settings that need it, and
`apply_wake_settings` re-applies it on save — an entry that only changes at the
next reboot is a switch that reads as broken.

The name changed with it: `configure_start_hidden` is `configure_resident`,
because with an empty `windows` array there is nothing to start hidden. It
installs the tray, builds the island and applies the document.

---

## Q2 — Wake engine

> Gap audit: *candidates evaluated on licence, offline operation, idle CPU, model
> size, multi-phrase support, and whether it can run in-process beside a Python
> worker without a second heavyweight runtime.*

### Choice

**sherpa-onnx keyword spotting, `sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01`,
int8, running in-process in the Rust runtime through the `sherpa-onnx` 2.0.1 crate —
listening for the wake phrase **"Hey Sayuri"**, with **"OK Sayuri"** as the second
phrase.** The keywords file, in model tokens, at score `2.0` / threshold `0.05`:

```text
▁HE Y ▁SAY ▁RE E
▁O K ▁SAY ▁RE E
```

> **This is not the file the app loads today.** On 2026-11-20 the user
> clarified the target as the Japanese "Sayuri" rather than "say-ree" and asked
> for the voice-tuned list, so the runtime selection became
> `keywords_actual_voice.txt` (`▁HE Y ▁SAY ▁YOU`). The block above is the list
> the bench corpus was built against and every number in this section measures;
> both are recorded, and [the two keyword files](#the-two-keyword-files-and-which-one-is-current)
> below says which instrument is for which.

The phrase is the **full name**, not the nickname, and the measurement is the
reason. "Hey Sayu" tokenises to `▁HE Y ▁SAY ▁YOU` — literally the English words
"hey say you" — and that spelling recorded **218 false accepts** in stress replay
against ordinary speech (evidence 9). The display name is `Sayu` and the persona
is `Sayuri`; the wake phrase follows the speech evidence, because speech is where
the two names part company.

### Candidates screened before measurement

Screened on the plan's hard filters first — licence, offline, no Python
dependency — which eliminated the rest before any of them was benchmarked. No
accuracy claim is made about any of them:

| Candidate | Ruled out on |
| --- | --- |
| openWakeWord and every other Python-based detector | The plan forbids a wake dependency the worker would inherit; the worker is spawned per session and pays its import cost. |
| Picovoice Porcupine | Vendor licence rather than Apache-2.0, and a custom phrase such as "Hey Sayuri" is generated through the vendor's console — an account in the wake path. |
| Cloud ASR / LLM as the detector | Wake must work with the provider down and the configuration wrong (VISION, "Performance is a feeling" rule 2). Non-negotiable offline. |

### Measured evidence

**1. Licence.** Crate `sherpa-onnx` 2.0.1 declares `license = "Apache-2.0"` and
ships a `LICENSE` file; the model's `README.md` front-matter declares
`license: Apache License 2.0`. No attribution or redistribution obligation beyond
Apache-2.0's notice requirement.

**2. Offline.** Local ONNX graphs, no account, no network. The whole bench ran
with no network access on the detection path.

**3. Idle CPU and memory while listening** (the budget number):

| State | RSS | CPU (one logical processor) |
| --- | --- | --- |
| Constructed, not decoding | 51 MB | **0.00%** (0.00 s over 60 s) |
| Decoding silence in real time, 100 ms feed | 58 MB | **3.3–4.2%** (9 runs; 4 earlier runs read 7.3–8.6%, see budget caveat) |

The loop was verified to keep exact pace with the feed (`fed == wall` at every
10 s checkpoint), so the figure is "keeps up with a microphone", not a loop racing
ahead. The decode rate is fixed by the model's 320 ms chunk: 187 decodes per 60 s
whether audio arrives in 100 ms blocks or 10 s blocks.

**4. Model size.** Deployable set is **5.3 MB**: encoder 4.58 MB + decoder 0.27 MB
+ joiner 0.16 MB (all int8) + `bpe.model` 0.23 MB + `tokens.txt`. The directory is
19.19 MB only because the fp32 graphs ship beside the int8 ones; the runtime
loads int8.

**5. Detection speed, on this machine, in Rust, with no Python.** With the
Sayuri keywords: spotter construction **2359 ms**, **RTF 0.033–0.049** across 16
clips (`q2_sayu_bench.txt`). The pre-rename engine bench measured 1380 ms and
RTF 0.027–0.035 on `HEY LUMINE` clips. Either way decode runs two orders of
magnitude below real time. Detection *quality* for the current phrase is
evidence 9 below.

**6. Multi-phrase, and adding a phrase without a rebuild.** Phrases are **data**:
one line per phrase in a keywords file, read at spotter construction. Two phrases
are configured (`HEY SAYURI`, `OK SAYURI` — tokenised exactly as the file in
Choice shows). Adding or editing a phrase is a
file write, not a rebuild; applying it at runtime means recreating the *stream*,
which does not reload the model — `create_stream_with_keywords(&str)` exists on
the crate for exactly this. The cost of that recreation is not yet measured and
belongs to W2.

**7. Score and threshold — half answered, and the half that is not is named.**
`KeywordSpotterConfig` exposes `keywords_threshold` (default `0.25`) and
`keywords_score` (default `1.0`), so **the threshold is configurable**, which is
what acceptance criterion 5 requires. A **per-hit confidence score is not exposed**:
the result JSON observed on a real hit (engine bench, pre-rename phrase) is

```json
{"start_time":0.00, "keyword":"HEY LUMINE",
 "timestamps":[0.32,0.36,0.48,0.52,0.60,0.72,0.80],
 "tokens":[" HE","Y"," ","LU","M","IN","E"]}
```

— keyword, tokens and timestamps, no confidence. Consequence: the threshold is
tuned by **sweeping it offline** and recording hit/false-accept rates per value
(that is what the W2.6 read-only probe is for), not by reading a score off a live
detection. Nothing in the phase needs a per-hit score; a *boolean with a
configurable gate* is the honest description of what this engine produces.

**8. In-process beside the Python worker.** The spotter runs in the Tauri
process. The Python worker inherits no wake model, no new import and no new
dependency — the worker is spawned per session and stays untouched. No second
runtime: no Python, no Node, no WASM, no subprocess. The crate builds and links
on this machine (one `LNK4098 LIBCMT` linker warning, no errors).

**9. The wake phrase itself, re-benched after the rename.** The phrase changed
from the pre-rename `HEY LUMINE`, so every phrase-level number below was
re-measured on corpora built for "Hey Sayuri" / "Hey Sayu". Recorded in the
`q2_*.txt` files indexed at the end of this document.

| Corpus | `SAY REE` @2.0/0.05 (full name) | `SAY YOU` @1.0/0.25 (nickname) |
| --- | --- | --- |
| TTS wake clips, 2 voices × 4 rates (`q2_rate_sweep.txt`) | **32/32** | 18/32 |
| TTS wake clips, default rate, both voices (`q2_full_negative.txt`) | **38/38** | 22/40 |
| 71 negatives, one pass | **0** false accepts | 12 false accepts |
| same 71 negatives ×20 stress = 4913 s of speech | **0** false accepts | **218** false accepts |
| 48-clip attack corpus (ordinary English aimed at the tokens) | **0/48** | 6/48 |
| Determinism, 3 fresh-stream passes × 4 clips (`q2_sayuri_verify.txt`) | `[1.40, 1.40, 1.40]` every pass | — |
| Degradation control: TTS at human level + real room tone (`q2_snr_control.txt`) | **4/4** | 0/4 |

Two controls keep that comparison honest:

- **The transcriber cannot be the source of any count.** ASR returns nothing
  plausible on silence, white noise or room tone (`'AND'`, `'AND'`, `''`,
  `'WHO'` — `q2_hallucination.txt`), and the KWS counts never pass through ASR
  at all.
- **The room is quiet enough for the degraded control to mean something.** TTS
  clips measure −21.7 dBFS rms, human speech −54.3 dBFS, room tone −67.0 dBFS —
  a 14.3 dB margin of speech over room (`q2_snr_control.txt`). Attenuating the
  TTS clips to human level and adding real room tone costs the nickname its
  entire 4/4 and leaves the full name at 4/4; a repeat of the same control on
  the human sample's own audio gave nickname 0/4, full name 2/4
  (`q2_human_bench.txt`).

### The human sample, and the confound it carries

Sixteen trials were captured from a real person reading the prompts — six
"Hey Sayuri", six "Hey Sayu", four negatives (`q2_human_capture.txt`,
`q2_human_bench.txt`). The capture is genuine, distinct, voiced speech: ASR
transcribes the negatives near-verbatim (`neg_04` → `THE QUICK BROWN FOX JUMPS
OVER THE LEATHY DOG AGAIN`) and levels are healthy (peaks −8 to −33 dBFS).

On this sample: nickname **2/6** raw (3/6 with the level boosted), full name
**0/6** — and all six alternative token spellings of the full name also scored
0/6 while scoring 0/4 on TTS too (`q2_sayu_sweep.txt`, 10 candidates, guarded
by a vocabulary check that fails loudly on an invalid token). Two hypotheses
were tested and both ruled out:

- **Pronunciation.** ASR renders the name the same from TTS and from the person
  (`HAYSAIRIE` vs `HE SAIRI`, `HAYSAYOU` vs `HEYSAYOU` —
  `q2_asr_tts_vs_human.txt`). The same sounds are being said.
- **Spelling / tokenisation.** No alternative spelling detects the sample
  (sweep above), so the keyword string is not the variable.

What differs is **acoustic**: the sample was captured through `Virtual Mic
(Virtual Mic for AudioRelay)` — the physical microphone's jack reports
undetected, so it is the only input device available — at −54.2 dBFS against the
TTS clips' −21.7 dBFS.

**Status: provisional on a physical-microphone re-run of the same 16 trials.**
The capture rig prints each prompt before the beep, so nothing is a surprise. If
`SAY REE` detects on real hardware, Q2 closes. If it does not, the sweep's 0/6
rows say no spelling is the escape, and the change would have to be a *trained*
model rather than a token string — which is what the open trial under "what
would have changed it" below tests.

**Current runtime selection (2026-11-20):** the user clarified the target as
Japanese "Sayuri", not "say-ree", and asked to use the voice-tuned phrase list.
The native detector and live-mic diagnostic therefore use
`agent/wake/keywords_actual_voice.txt` (`HEY SAY YOU` / `OK SAY YOU`). This list
detects the user's saved voice sample as `HEY SAY YOU`; the earlier benchmark
results above remain historical evidence for the other token list, not the
current runtime configuration.

### The one piece still to build, and its risk

The keywords file must hold **model tokens, not plain text** — a plain-text file
is rejected by the engine, and greedy longest-match tokenisation is *not* a valid
substitute (it detected 0 of 4 phrases on a set where the two disagree). The
vocabulary itself is verified against `tokens.txt` (500 tokens): `▁HE Y`,
`▁SAY`, `▁RE E`, `▁O K` all exist; bare `SAY` / `YOU` / `SA` / `IRI` do not,
and the sweep script fails loudly (`check()`) on any token the vocabulary
lacks. A pure Python unigram Viterbi tokenizer reproduces sentencepiece's
output **44/44** on
the phrase corpus, which settles the algorithm; it has **not** yet been ported to
Rust. That port is W2 work, with no sentencepiece and no Python at runtime.

**Risk:** if the Rust tokenizer drifts, phrases fail to detect *silently* — the
engine simply never fires. **Mitigation:** a test that runs the Rust tokenizer
against the same 44-phrase corpus and fails on any disagreement, written with the
port, not after it.

### The trained-model trial: `livekit-wakeword`

The human sample's 0/6 is the one result sherpa cannot be talked out of. The
sweep already rules out the two cheap escapes — pronunciation and spelling — so
what remains is a **trained** model rather than a keyword string. Two of those
are being measured rather than assumed.

**What it is.** LiveKit's trainer takes the phrase as *text*, generates TTS
variants per speaker with hard negatives, and trains a phrase-level classifier.
There is no tokenisation step and no keywords file, which removes the failure
mode this section just described. On paper it clears the plan's hard filters:
Apache-2.0, offline inference, the `livekit-wakeword` 0.2.0 Rust crate from
`livekit/rust-sdks`, ~7 MB ONNX, 16.5 ms/s of audio ≈ 1.7% of one logical
processor, and a score calibrated so 0.5 ≈ 0.5 false alarms/hour.

**The first run did not fail on the engine.** It died on the *gateway*:
`setup` synthesizes its corpus through LiveKit Inference, which metered itself
out mid-run — **2730 HTTP 429**s and `228 of 1296 clips failed TTS ... so it was
not kept` — and the same 429 came back on a single probe two days later. No model
was produced. The trial was blocked on quota, not on whether a trained classifier
works here.

**The substitution.** A `sitecustomize` shim swaps the one seam every clip passes
through (`Synthesizer._make_tts`) for a direct call to
`api.cartesia.ai/tts/bytes`, with the same `sonic-3` model, the same
phoneme-steered transcript (`<<ˈ|h|eɪ>> <<ˈ|s|eɪ|ˌ|j|ɝ|i>>`, verified 200 rather
than assumed) and the same cache key, so clips from either path are
interchangeable. Phoneme rendering, augmentation, the splits and the trainer are
untouched — only the mouth is different. The shim is proven end to end before the
long run: 359 voices, a 251/108 held-out split with zero overlap, a clip that
synthesizes to 1.16 s of real speech (peak 0.604), and the pipeline's own
fast-fail probe passing.

**The caveat that has to travel with the numbers.** The bundled voice catalog is
written for LiveKit Inference, whose Cartesia voice ids are **not** public library
ids: 27 of its 43 answer `404 Voice not found` on a direct key, leaving 16
speakers — not a speaker population to train a wake word on. The catalog was
therefore rebuilt from Cartesia's own library: **359** active, public, English
voices (228 US, 36 UK, 21 AU, and the rest across ZA/SG/NZ/IE/IN). Consequence:
this model's recall is **not comparable** to the published 89% @ 0.5 FA/h figure,
which was measured on the bundled population. The only comparison that counts is
head-to-head against `SAY REE` on the same four corpora, and that is what
`bench_head_to_head.py` produces.

**Corpus.** `data_dir: ./data_cartesia`, deliberately separate from the quota-dead
run: the voice population changed, so its clips can never be hit again, and mixing
the two would put one speaker on both sides of the held-out split. Per split,
1000 phoneme-steered positives, 500 confusables and 150 sentences, with a
1296-clip test set. Hard negatives are `hey say you`, `hey say your`, `hey siri`,
`hey sorry`, `hey seri` — the first is the direct answer to the nickname's 218
false accepts. `seri` needed an explicit `pronunciations:` entry (`S EH1 R IY0`)
because it is outside CMUdict, and the trainer refuses a hard negative it cannot
pronounce rather than silently dropping it.

**Status: blocked on metered TTS, twice, and never yet on the engine.** `setup`
ran to **59%** of its first split (674 of 1150 utterances) and then every request
— across all four keys, which turn out to belong to one account — came back
`402 Model credits limit reached`: **615** of them in a row. The substitution
worked exactly as designed and then ran out of purchased speech.

That distinction is the whole of what this paragraph is for. **Measured and
standing:** the shim, the 359-voice population, a 251/108 held-out split with
zero overlap, a clip that synthesizes to real speech, and the trainer's config
accepting both the phrase and its hard negatives. **Not measured: a single
detection number.** The trial has now been stopped by a quota in both gateways
before it ever reached a model, so nothing here is evidence for or against a
trained classifier.

**What any future attempt has to change.** A free TTS (Piper, or any local
synthesizer) is not a retry of this run, it is a **third corpus with a third
voice population** — and one that would be comparable to neither of the two that
failed. If it is done, it is recorded as its own corpus with its own caveat, and
its model is scored on the *same* four corpora as everything else, so the only
thing that varies is the model.

**Why a free TTS was considered and then refused.** The obvious escape is a local
synthesizer — Piper, the engine openWakeWord trains with — and both halves of it
are reachable from this machine (probed: GitHub release `206`, Hugging Face voice
`206`). It was still refused, for a reason that is specific to this experiment
rather than to effort:

- **It cannot be steered to the pronunciation under test.** Cartesia takes the
  phrase as phonemes (`<<ˈ|s|eɪ|ˌ|j|ɝ|i>>`), which is how the corpus says
  `SAY-ree` the way the human sample says it. Piper has no phoneme input; handed
  `Hey Sayuri` it says the name the way its own English phonemizer reads it —
  `say-YOO-ree` — and a model trained on a *different word* would fail on the
  human clips for a reason that has nothing to do with trained-versus-tokenised.
  A negative result would then be uninterpretable, which is worse than no result.
- **The population would be too thin to generalise from.** Twenty-odd synthetic
  speakers, clean, at −21 dBFS, scored against one person through a virtual
  microphone at −54 dBFS. Augmentation covers level; it does not cover a
  distribution that never contained a real voice.

**So the route to finishing this is a top-up, not a substitute.** Cartesia's
credit limit is the only thing standing between the design above and a model, and
the design is the one that produces an interpretable number. Until then the trial
is recorded as *evaluated, blocked, deferred* — which is exactly the outcome Q2
reserved for it — and sherpa stands.

**What the microphone session does without it.** The 16-trial sample is a paired
comparison: same audio, both engines. Sherpa's 0/6 stands on its own as a
measurement of *sherpa* on that audio, and the physical-microphone re-run either
clears it or does not. What the trial would have added is a second opinion on the
same clips, not a prerequisite for reading the first one.

### The two keyword files, and which one is current

Two keyword files ship, and they are not two spellings of one decision:

| File | Tokens | What it is |
| --- | --- | --- |
| `keywords_actual_voice.txt` | `▁HE Y ▁SAY ▁YOU` | **Current.** Selected 2026-11-20 (above, under Q2's human sample). |
| `keywords_sayuri.txt` | `▁HE Y ▁SAY ▁RE E` | Historical. The list Q2's benches measured; `q2_piper_vmicro_bench.txt` names it and reports `HEY SAY REE`. |

They differ because a keywords file holds **tokens**, not words: turning a
phrase list into one needs a grapheme-to-phoneme step the detector does not
have, so each pronunciation is a file rather than a setting. `wake.rs` loads
one constant — `KEYWORDS_FILE` — and the tests assert its name, so changing
what she listens for is a deliberate edit in both places rather than a default
that drifts.

**The benches point at the other file, on purpose.** `q2_piper_vmicro_bench.py`
and `wake_real_test.py` name `keywords_sayuri.txt` because that is what their
recorded outputs were produced with; repointing them at the current file would
make a re-run measure a different keyword than the number in this document
refers to, with nothing in the output to say so. The two instruments therefore
disagree with each other *and with the app*, and each says which file it is for.

Q2's `### Choice` above still shows the `▁HE Y ▁SAY ▁RE E` block, because that
is the block the bench corpus was built against and the numbers below it are
about. The runtime selection is the 2026-11-20 record.

### What would have changed it

- The crate failing to link on this machine (it links; the alternative was a
  subprocess or a WASM build, both rejected by the plan's "no second runtime"
  filter).
- Tokenisation being unreproducible outside sentencepiece (it reproduces 44/44).
- Idle listening above **5% of one logical processor** or the model above
  **65 MB** RSS (measured 3.3–4.2% and 58 MB) — that would have sent the search
  back to smaller engines or to a duty-cycled listener, which the plan does not
  want.
- Any licence or account requirement appearing anywhere in the wake path.
- False accepts on the corpora (measured **0** across 4913 s of stress replay
  and 0/48 on the attack corpus; the nickname's 218 are what moved the phrase
  from "Hey Sayu" to "Hey Sayuri").
- **The physical-microphone re-run of the 16 human trials missing `SAY REE`** —
  then the phrase is back in question. The token sweep shows that no spelling
  rescues it, so the fix would be a trained model rather than a keyword edit.
- **The `livekit-wakeword` trial beating `SAY REE` head to head** (above). It is
  the one candidate that could reopen the nickname as the wake phrase, because a
  trained classifier does not have the token string's problem. It changes the
  engine only on a measured win across the human sample, the TTS regression, the
  71 negatives and the 48-clip attack, inside the 5% / 65 MB budget; otherwise it
  is recorded as evaluated and deferred, and sherpa stands.

---

## Q3 — Utterance transcription

> Gap audit: *local STT on the buffer, or one post-wake cloud call as the first
> slice with local as the Phase 8 destination?*

### Choice

**Local STT first: `sherpa-onnx-zipformer-small-en-2023-06-26` (int8), with Groq
`whisper-large-v3-turbo` retained behind a configuration seam as the fallback.**
This is provisional on the acoustic half of §3.3, which this machine cannot run —
see below.

### Measured evidence

Recorded in `q3_asr_bench.txt` and `q3_asr_robust.txt`; both scripts re-ran
deterministically and reproduced their earlier numbers.

**Model:** 26.31 MB deployed (int8 encoder 24.81 + decoder 1.25 + joiner 0.25 +
`tokens.txt`), `license: apache-2.0` in the model's `README.md`.

**Accuracy on real human speech** (the model's own LibriSpeech test clips):

| Clip | Latency | RTF | WER |
| --- | --- | --- | --- |
| `0.wav` | 281 ms | 0.042 | **0.0%** |
| `1.wav` | 832 ms | 0.050 | **4.2%** |

Mean **2.1% WER** on real speech.

**Accuracy on the synthesised wake + request clips** (character error rate — word
error rate punishes the right answer here, because "Lumine" is out of every
model's vocabulary and "OK" tokenises as "O K"; these clips predate the rename,
so the §3.3 run regenerates them with "Hey Sayuri" and re-measures):

| Condition | Local mean CER | Groq whisper-large-v3-turbo mean CER |
| --- | --- | --- |
| Clean (voice A) | 19.3% | **14.0%** |
| White noise at 10 dB SNR | 25.8% | **14.0%** |
| White noise at 5 dB SNR | 37.8% | **14.0%** |
| Different voice (Zira) | **13.1%** | 18.6% |

**Latency:** local **60–178 ms** per clip, RTF **0.039–0.060**, one thread. Groq
**219–2949 ms** — the tail is two orders of magnitude worse than the median and is
entirely network-dependent.

**The content of the request survives in every condition for both engines.**
Twelve of the sixteen robustness clips carry a request (`weather`, `music`,
`browser`); all twelve hypotheses contain their content word for local, and all
twelve for cloud, across the clean, noisy and second-voice groups. The errors are
in the wake phrase and the function words, not in what was asked for.

### Why local, given local is less accurate on this set

- The plan's decision rule is *"if local is not usable on modest hardware, ship
  one post-wake cloud call."* Local **is** usable on modest hardware: RTF 0.04,
  60–178 ms, 26 MB, one thread, on a 4c/8t machine that is also running the
  listener. The rule points at local.
- The wake path must not depend on the network. A cloud call after wake is
  architecturally legitimate (it is after the ring buffer, never before), but it
  puts a 2.9 s tail on the interaction the vision requires to feel instantaneous.
- The accuracy gap (19.3 vs 14.0 CER) is real and is exactly why the Groq seam
  stays: it is a configuration switch, not a second architecture. If the acoustic
  run shows local degrading on real microphone audio, flipping to cloud-first
  changes one setting.

### What is blocked, and what that blocks

**This machine has no physical microphone** — both `Microphone` devices report
`Present = False`, and the default input is virtual. §3.3 asks for accuracy and
latency *"with a headset and with laptop speakers"*, which is an acoustic loopback
through real hardware. It cannot be run here.

Consequences, stated rather than glossed:

- Every Q3 number above is **synthesised speech**, not a microphone. The relative
  local/cloud comparison is sound (same clips, both engines); the absolute
  numbers are not yet the product's.
- Phase 1's manual acceptance run (11 on-target criteria, including suppression
  and false-accept/false-reject recording) **cannot start** until a microphone is
  attached.
- The `local → Groq` decision is **provisional** on that run.

### What would have changed it

- Local latency above ~1 s or RTF above 1.0 on this machine (measured 60–178 ms,
  RTF ≤ 0.06) — that would have made cloud the first slice regardless of accuracy.
- The acoustic run showing local unusable on real microphone audio → flip to
  cloud-first; the seam exists for this and changes no ring buffer, lifecycle or
  island code.
- A cloud-only first slice being *required* would have changed nothing in the
  architecture: the plan already permits it, and the ring buffer, lifecycle and
  island are identical either way.

---

## Q4 — Island technology

> Gap audit: *a second Tauri webview, or a native overlay that does not drag
> WebView2 into the wake path? This is the main determinant of R1 and R7.*

### Choice

**A Tauri webview island, created at boot while `visible: false`, and *shown* on
wake.** Not created on wake.

### Measured evidence

| Measurement | Value |
| --- | --- |
| Re-show of an already-created hidden window | **5.09 ms**, 5.22 ms (harness island); **7.38 ms**, 8.16 ms (real app) |
| Island window built from process start | 834 / 850 / 982 ms |
| Second window created from a *warm* runtime | **144 ms** |
| Island webview idle cost | ≈ 330 MB RSS, **0% CPU** |

**Wake-to-first-pixel is 5–8 ms**, and it is a `ShowWindow` on a window that
already exists.

**The bundle-size question, answered.** §3.4 asks *"how big can the island's
bundle be before wake-to-pixel suffers."* Because the window is created at boot
and only *shown* on wake, the answer is: **bundle size does not affect
wake-to-pixel at all.** It is paid once, at boot (window creation 834–982 ms,
hidden), and again as idle memory. What bounds the island's bundle is therefore
ADR-0006 — it must not import `pages/` or `features/settings`, because the island
is a separate entry point with its own bundle — and not the latency budget.

**Why not a native overlay.** It would remove ≈ 330 MB from the idle resident and
take WebView2 out of the wake path entirely. Against that:

- The measured gain in wake-to-pixel is **at most 8 ms** — `ShowWindow` is already
  5–8 ms, and that is the whole of what is on the wake path today.
- It forfeits the React/CSS island design for every future island surface:
  Phase 2's tool progress and permission cards, the state rendering, the
  appear/retract animation. That is a second rendering stack written once and
  maintained forever, to buy 8 ms and 330 MB.

330 MB is material by this document's own definition, which is why the choice is
recorded with a reversal condition rather than as a preference (below).

**One risk the measurement exposes:** a window created at boot may not have
*painted* when the first wake arrives, and the user would see an empty island.
The wake listener must therefore not arm until the island reports first paint;
window creation is 834–982 ms from process start, and "wake service listening"
comes after it.

### What would have changed it

- Re-show above **100 ms** (measured 5–8 ms) — at that point the wake path would
  have been carrying real work and the native overlay's argument would be about
  latency rather than memory.
- The island webview's idle floor above **500 MB** (measured ≈ 330 MB) — that
  would have put the idle resident over budget no matter what else was cut.
- Phase 1's scope growing to include a native rendering stack anyway.
- **Reversal condition carried into W8:** if the measured idle resident exceeds
  450 MB with the island resident, the island becomes on-demand (cost: the first
  wake after boot pays window creation, 834–982 ms, and every later wake keeps
  5–8 ms) before any native-overlay work is considered.

---

## What this document does not settle

- **Q5–Q12** of `gap-audit.md` — monitor selection, idle period,
  permission-ledger accounting, tray contents, sleep wording,
  packaging. Each belongs to the workstream that needs it. (The wake phrase
  itself is named in Q2 — "Hey Sayuri" / "OK Sayuri" — pending its
  physical-microphone confirmation.)
- **Any acoustic measurement through real hardware.** No *physical* microphone
  on this machine (Q3 above); the one human sample that exists went through a
  virtual input device and carries the confound Q2 names.
- **The Phase 1 manual acceptance run** — 11 on-target criteria and 5 kill
  criteria — which is blocked on the same microphone.
- **The wake listener's long-window CPU**, which W8 must re-measure per the
  budget caveat.
- Everything in §2 of the plan remains a non-goal: no new tool, no new full-UI
  page, no memory, no proactive behaviour, no barge-in, no multi-turn without a
  wake, no packaging or `bundle.active` change, no CI.

## The rename to Sayu, and where it stops

The product is **Sayu**; the persona is **Sayuri**. That is a Tier A change, done
now because everything downstream — keyword files, docs, acceptance copy, the
persona itself — would otherwise have to be rewritten twice.

**What moved.** 254 tracked files and 1119 lines, by a regex on `\bLumine\b`
only. Glued identifiers therefore survive by construction rather than by a
follow-up pass: `LumineState`, `LumineEmotion`, `LumineAvatarEngine`,
`useLumineVoice` and `openLumineBrowser` are untouched, because a word boundary
does not fall inside them. **Sayuri** appears in exactly two files —
`agent/prompts/persona.md` and `persona_core.md` — and nowhere else.

**What deliberately did not move.** The name is not one thing, and the split is
the point:

| Tier | Examples | Status |
| --- | --- | --- |
| A — human-facing | window title, `productName`, UI strings, transcript copy, docs, persona, wake phrase | **renamed** |
| B — protocol identifiers | `agent_name="lumine"` ↔ `role: "lumine"`, the `LUMINE_EVENT ` prefix, `lumine.*` topics, `com.art.lumine`, the keyring service, Cargo package → `lumine.exe` | **not renamed** |

Tier B is deferred on purpose: those values are matched on both sides of a
process boundary, and a half-renamed wire name fails *silently* — an event
stream that stops arriving, a credential slot that reads as absent. Tier A is
where a stale name is visible to a person, and that is the tier worth doing
first.

**Three wire values were renamed by the regex and then put back**, because they
are Tier B: `AGENT_IDENTITY = "Lumine"` in `voice-manager.ts` (the identity the
worker matches against its dispatch), `sender_identity="Lumine"` in
`test_permission_gate.py`, and `"Lumine.exe"` in `test_desktop_freshness.py`.
Leaving any of them renamed would have been a silent Tier B change smuggled in
by a text sweep.

**Verified mechanically, not by reading the diff.** A regex cannot tell a product
name from a copyright symbol, so `verify_rename.py` asserts the stronger
property: line counts are unchanged, and every differing line is the previous
line with `Lumine` replaced. Result: 254 files, 1119 lines, **0 unexplained**.
The five lines it flags afterwards are the deliberate logo-path fixes below.

**Two assets were broken before the rename and are fixed by it.** Five
references pointed at `/lumine-logo-512.png`, a file that has never existed — so
`index.html`'s icon and the About screen's mark were already 404ing. The source
image was also 1254², not 1024². Real `sayu-logo-512.png` and `sayu-logo-1024.png`
are generated from it (PIL/LANCZOS), and all five references repointed.
`Lumine-GitHub-animated.gif` and `Lumine-app.png` were `git mv`-renamed to match.

**The four-file agreement, checked.** `productName` and the window `title` are
`Sayu`; `index.html`'s title and meta are `Sayu`; `branding.ts`'s `APP.name` is
`Sayu`; `Cargo.toml`'s description is swept. `identifier` stays
`com.art.lumine` and `package.json`'s `name` stays `lumine` — both Tier B.

**Gates after the sweep:** Python suite 2498 tests OK; `npm run check` all
passed; `npm run build` and `cargo check` exit 0. The check gate surfaced **two
pre-existing defects** that the rename did not cause — an assertion feeding
`elapsed_ms` to a band that deliberately reads `duration_ms`, and a rejected
profile classified `bad` where the same file's own check says a degraded session
is a warning. Both are fixed, with the reasoning recorded at the site.

## Evidence index

All raw output lives outside the repository (session artifacts) and is quoted
above so this document stands alone:

| File (session temp) | Holds |
| --- | --- |
| `q1_none_window.txt`, `q1_one_window_hidden.txt`, `q1_big_only_hidden.txt`, `q1_two_window.txt`, `q1_late_two.txt` | Q1 harness runs: RSS/CPU per configuration, window-build timings, on-demand dashboard |
| `q1_real_lumine_hidden.txt` | the invalidated dead-page run, kept on purpose |
| `q1_real_lumine_hidden_rendered.txt`, `q1_real_lumine_visible.txt` | the real binary, hidden and visible |
| `q2_kws_bench.txt`, `q2_kws_stress.txt` | Rust detection: 4/4 hits, 0 false accepts in 462.5 s, 3-pass determinism |
| `q2_kws_idle_rss.txt`, `q2_kws_idle_cpu.txt` | listener RSS (51/58 MB) and CPU-seconds windows |
| `q2_rate_sweep.txt`, `q2_full_negative.txt`, `q2_sayuri_verify.txt`, `q2_head_to_head.txt` | Sayuri-phrase bench: rate sweep, 71 negatives ± stress, determinism, head-to-head vs the nickname |
| `q2_sayu_sweep.txt` | 10-candidate tokenisation sweep, vocabulary-guarded |
| `q2_asr_tts_vs_human.txt`, `q2_hallucination.txt`, `q2_snr_control.txt`, `q2_master_asr.txt` | controls: pronunciation, ASR hallucination, SNR/degradation, master-vs-per-trial alignment |
| `q2_human_capture.txt`, `q2_human_bench.txt` | the 16-trial human sample and its bench (virtual-mic caveat) |
| `q2_sayu_bench.txt` | Sayuri-keyword construction time and RTF |
| `q3_asr_bench.txt`, `q3_asr_robust.txt` | local vs Groq CER/WER, latency, noise and voice robustness |
| `voices_library.json`, `lkwb/hey_sayuri.yaml`, `setup_cartesia.log` | the `livekit-wakeword` trial: the rebuilt 359-voice catalog, its trainer config, and the corpus-generation log |
| `cartesia_shim/sitecustomize.py` | the shim that moves corpus TTS from LiveKit Inference to Cartesia direct |

Harness and scripts: `lumine-measure/` (window-set harness), `measure.ps1`
(RSS/CPU sampler), `cpu_kws.ps1` / `sample_kws.ps1` (listener CPU and RSS),
`kws-rust/` (the Rust probe), `asr_bench.py` / `asr_robust.py` (Q3),
`human_capture.py` / `bench_human.py` / `sweep_human.py` (the human sample and
its benches), `bench_head_to_head.py` (sherpa vs the `livekit-wakeword` trial),
`agent/wake/keywords_actual_voice.txt` (the current runtime keyword file).
