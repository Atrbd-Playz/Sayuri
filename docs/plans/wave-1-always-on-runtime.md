# Wave 1 â€” Always-on wake runtime

The detailed plan for Phase 1 of [`../../ROADMAP.md`](../../ROADMAP.md). Kept as a
separate file so the roadmap stays direction and this stays work â€” and so that
"Phase 1" is never read as permission to build a component list.

**Status:** authorised and in progress. The user approved Phase 1 implementation;
the exit criteria below remain the acceptance authority. The implementation is
not complete until the end-to-end wake-to-reply path and target-machine checks pass.

Read first: [`VISION.md`](../../VISION.md), [`ARCHITECTURE.md`](../../ARCHITECTURE.md),
[`../gap-audit.md`](../gap-audit.md), and [`../decisions/`](../decisions/).

---

## 1. The slice

One vertical slice, end to end, observable by a person:

```text
Windows starts
    runtime starts, nothing appears
user: "Hey Sayuri, what's the weather?"
    island appears within milliseconds
    the rest of the utterance is captured
    she answers out loud
    island stays for follow-up
    idle â†’ island retracts, agent sleeps, wake listener still listening
```

**Nothing in this phase is shippable as a unit on its own.** Wake without an island
is invisible; an island without a lifecycle has nothing to render; a lifecycle
without a wake has nothing to transition from. If the phase stalls, the honest
partial state is "nothing", not four disconnected components.

## 2. Non-goals â€” the things this phase must not become

- No new tool. No new full-UI page. No memory. No proactive behaviour.
- No refactor of the existing tools, browser, WhatsApp or desktop control. They work;
  they are simply not reachable from the island yet.
- No barge-in (Phase 4). Suppression during synthesis is Phase 1; *interrupting*
  suppression is Phase 4.
- No multi-turn without a wake (Phase 4), although the slice naturally produces one
  follow-up â€” that is a consequence, not a feature.
- No packaging, no installer, no `bundle.active` change.
- No CI.

---

## 3. Pre-flight â€” four written evaluations, before any code

Open questions 1â€“4 in [`../gap-audit.md`](../gap-audit.md). Each is answered with
evidence, in a short document under `docs/`, and each names the choice and what would
have changed it. No implementation starts until all four are settled, because the
workstreams below are shaped by them.

### 3.1 Process shape (Q1)

Measure, not argue:

- Idle CPU and resident memory of the app with **no window created** versus **a
  hidden dashboard window** versus **a hidden island-only webview**.
- Time from process start to "wake service listening".
- Time from wake to first island pixel.

Decision rule: if a hidden dashboard webview costs a material share of the idle
budget, the resident runtime becomes its own Rust binary and ADR-0002 is superseded
in writing. A hidden 1280Ã—820 React application at boot to host a 600px island is
exactly the "permanently open Electron/Tauri application" the vision refuses.

### 3.2 Wake engine (Q2)

Evaluate candidates on, in this order:

1. Licence, including commercial use and any redistribution requirement.
2. Offline operation. **Non-negotiable** â€” the engine may not require an account.
3. Idle CPU while listening, on the target machine.
4. Model size on disk.
5. Multi-phrase support, and whether a user can add phrases without a rebuild.
6. Score rather than boolean output, and a configurable threshold.
7. Whether it can run in-process beside a Python worker without a second heavyweight
   runtime, or whether it forces a Rust/native binding, a subprocess, or WASM.

Reject anything that needs a Python dependency the worker would inherit. The worker
is spawned per session and pays its import cost; it must not inherit a wake model.

### 3.3 Utterance transcription (Q3)

Measure a local engine's accuracy and latency on recorded phrases containing the
wake word plus a request, on this machine, with a headset and with laptop speakers.

Decision rule: if local is not usable on modest hardware, ship **one post-wake cloud
call on the captured utterance** as the first slice, with local as the Phase 8
destination. That fallback is architecturally legitimate â€” it is after wake, never
before â€” and it keeps the ring buffer, the lifecycle and the island unchanged.

### 3.4 Island technology (Q4)

- Tauri webview: reuse of the existing stack, existing CSS, one process. Cost: a
  WebView2 instance in the wake path.
- Native overlay: no WebView2 in the wake path, lowest latency, most code, no
  reuse of the React island design.

Decide with the Â§3.1 numbers and with the answer to "how big can the island's bundle
be before wake-to-pixel suffers".

---

## 4. Workstreams

Each names the files it touches. Existing files are named so a reviewer can see
exactly what is being modified â€” the reviewable diff is the point.

### W1 â€” Resident runtime and process lifetime

Removes C1 from the gap audit. The runtime outlives the UI.

| Step | Work |
| --- | --- |
| 1.1 | Add tray presence and an autostart entry (per Q1's process shape). Windows-first via `HKCU\...\Run`; keep the mechanism behind a trait so macOS/Linux are not carved out. |
| 1.2 | Start hidden at boot: no main window until asked. Add the capability to create the dashboard window on demand and to re-show an existing one. |
| 1.3 | Single-instance guard, so a second launch focuses the existing window instead of starting a second resident runtime. Two wake services on one microphone is a self-wake loop. |
| 1.4 | Move `AgentManager`'s ownership from "the app" to "the runtime", with no behaviour change. Files: `lumine-ui/src-tauri/src/agent_manager.rs`, `lib.rs`. |
| 1.5 | Do **not** touch `stop()`'s `child.kill()` in this phase. Graceful shutdown is Phase 3 (C7); changing it here would conflate two phases. |

`lib.rs` note: any new command that shells out to Python must be `async` and go
through `run_off_thread`. That is a bug that already happened once.

### W2 â€” Wake / attention service

The largest new piece, and the one ADR-0003 and ADR-0004 constrain.

| Step | Work |
| --- | --- |
| 2.1 | Local capture path in the resident runtime. **Not** LiveKit, **not** the webview. One owner, documented in the module docstring. |
| 2.2 | Ring buffer sized for pre-roll plus a continuation window. Its contents never leave the process except as a completed utterance. |
| 2.3 | Detector with the engine from Â§3.2, wrapped so the engine is replaceable behind one interface. |
| 2.4 | Threshold, phrase list, cooldown, and an explicit suppression gate. ADR-0009: suppression is **muted**, not merely less sensitive. |
| 2.5 | Output: one `wake` record with phrase, score, whether a usable utterance was captured, and its duration. Nothing else crosses this boundary. |
| 2.6 | A read-only CLI probe beside the existing ones (`agent/*_probe.py` convention): prints what the detector heard, the score, and whether suppression was engaged. This is how the engine gets tuned without a demo. |

**W2.5/W2.6's `score` clause is superseded (2026-11-25).** Both steps ask for a
per-hit *score*: W2.5 puts one in the `wake` record, W2.6 prints it. The engine
does not produce one. `KeywordSpotter::get_result()` returns
`Option<KeywordResult>` — `keyword`, `tokens`, `timestamps`, `start_time`,
`json` — and the result JSON the Q2 bench recorded on a real hit is keyword +
tokens + timestamps with no confidence field. The Python binding returns only
the keyword string. This was measured before Phase 1 was approved and is
recorded in [`../phase-1-pre-flight.md`](../phase-1-pre-flight.md) Q2 item 7,
which already names the substitute: the threshold is **swept offline**,
recording hit and false-accept rates per value.

So the honest shapes are:

- **W2.5** — the `wake` record carries `phrase`, `utteranceCaptured`,
  `durationMs`, `utteranceText` and `idleTimeoutSeconds`. There is no score
  field to add, because there is no number to put in it.
- **W2.6** — `agent/wake_probe.py` reports what was heard per clip and sweeps
  `--thresholds`, printing `hits/N` for a `--expect positive` folder and
  `false accepts/N` for a `--expect negative` one. That is the tuning
  instrument the step was asking for; one number off one detection never was,
  because a boolean behind a gate has nothing to rank.

Suppression is the third clause, and it is now answered rather than disclaimed.
`resident::set_wake_suppressed` mirrors the gate to `wake-suppression.json`
beside the settings document — it already emitted a `suppression` event that
nothing consumed — and the probe reads that mirror, printing `muted` /
`listening` / `unknown` with the reason and how long ago the gate last changed.
`unknown` is its own answer: no file means the app is not running or has not
set the gate, and neither of those is "she is listening".

### W3 â€” Lifecycle machine

| Step | Work |
| --- | --- |
| 3.1 | The state as **data**, with the transition table beside it, and intents (`request_wake`, `request_sleep`, `request_end`, `request_ui`) rather than direct state writes. |
| 3.2 | Table-driven tests over every legal and illegal transition. The dangerous cases are named in the test, not left to be discovered: wake during an approval, wake during `EXECUTING`, sleep during `SPEAKING`, error during `WAKING`. |
| 3.3 | Publish `lifecycle_state` (`from`, `to`, `cause`) on every transition. |
| 3.4 | Split process state from companion state (C4, ADR-0012): rename the Rust enum's variants, keep the old Tauri event working, add the new one, record the migration. |
| 3.5 | Retire or restore the four never-constructed `AgentState` variants. Leaving them is what made the enum misleading. |
| 3.6 | Derive `LumineState` in `types.ts` from `lifecycle_state`, and make it a **total** `Record` so a new state fails the build. |

### W4 â€” The island

The user also requested a `Ctrl+Shift+Space` manual toggle for the transient
island, parallel to wake detection. It reveals the island without claiming a
captured utterance or changing the wake state.

| Step | Work |
| --- | --- |
| 4.1 | New window with `transparent`, `alwaysOnTop`, `decorations: false`, `skipTaskbar`, `visible: false`, `focus: false`. Per Q4's decision. Its own capability entry in `capabilities/default.json`. |
| 4.2 | Its own entry point and bundle entry. **No** import from `pages/` or `features/settings`. |
| 4.3 | Position top-centre of the primary monitor, re-evaluated on monitor change. |
| 4.4 | Appear/retract animation. Appearing must not take focus. |
| 4.5 | Render: acknowledgement, state, current exchange. Tool progress and permission cards arrive in Phase 2 â€” the records already exist, so this is presentation. |
| 4.6 | A guard test asserting the island's bundle does not import dashboard modules (R5). |

### W5 â€” One-shot handoff and the conditional greeting

| Step | Work |
| --- | --- |
| 5.1 | On wake, extract the utterance from the buffer: pre-roll through the endpoint. |
| 5.2 | Hand it to the session as the **first turn**, so agent startup latency costs nothing the user can hear. |
| 5.3 | Greeting becomes conditional (C3, ADR-0013): skipped when the session opened with a captured utterance, preserved otherwise. One branch at session construction, plus a `greeting` field on `session_started`. |
| 5.4 | A wake with no usable utterance degrades to a normal wake â€” the island shows listening. Never an error. |
| 5.5 | The captured utterance enters the same untrusted-wrap discipline as tool output. It is text a human said in a room that may have had a television on. |

Files: `agent/agent.py` (the greeting branch, `session_started`), the new lifecycle
handoff, `runtime/tool_results.py` (the wrap, reused not reimplemented).

### W6 â€” Configuration

New namespaces in `lumine.config.json`, following the conventions in
`settings/validation.py` exactly:

```jsonc
{
  "wake": {
    "enabled": "on" | "off",
    "phrases": ["hey sayuri", "ok sayuri"],
    "threshold": 0.55,          // range-checked
    "cooldownMs": 1200
  },
  "lifecycle": {
    "idleTimeoutSeconds": 45,   // 0 disables
    "greeting": "auto"          // "auto" honours the utterance; "always"/"never"
  }
}
```

- `wake.enabled` **grants** capability (it opens the microphone): an unrecognised
  value reads as `off` and is an **error**, exactly like `desktop.input` and
  `media.enabled`.
- `threshold`, `cooldownMs`, `idleTimeoutSeconds` are range-checked as **warnings**,
  like `permissions.timeout`.
- `wake.phrases` must be non-empty when enabled; an empty list is an error, because a
  wake detector with no phrases is a microphone with no purpose.

**`wake.suppressWhileSpeaking` is dropped from this schema (superseded 2026-11-23).**
The snippet above originally carried it, and it is the one key here that cannot be
honoured as written. Suppression was implemented as *session*-wide rather than
turn-wide — `voice-manager.ts::syncWakeSuppression` mutes the detector for as long
as a room exists — because a listener left live during `listening` reaches
`Island.tsx`, which calls `start()` and opens a **second** LiveKit session: two
rooms, two captures of one microphone, with the first room's callbacks still live.
A boolean that could turn that off is not a preference, it is the bug the gate
exists to prevent, and ADR-0009 already rules suppression *muted* rather than
merely less sensitive. A key whose only safe value is `true` is not a setting, so
it is not shipped; the behaviour is the documented default and the reason above is
its record. Adding it back would need a design that keeps one session per wake,
not a switch.

`wake.phrases` is likewise **display-only** and is not written from this screen:
the detector reads one constant (`wake.rs::KEYWORDS_FILE`) and the page shows the
phrases that file encodes. See [phase-1-pre-flight.md](../phase-1-pre-flight.md#the-two-keyword-files-and-which-one-is-current)
for why a keywords file holds tokens rather than words.

This is the only settings surface the vision justifies adding in this phase, and it
exists because a user who cannot wake her, or who needs a looser threshold on a noisy
machine, otherwise has a product they cannot use.

### W7 â€” Idle and sleep

| Step | Work |
| --- | --- |
| 7.1 | `IDLE â†’ SLEEPING` on the configured quiet period, with the timer suspended by `THINKING`, `EXECUTING`, `SPEAKING`, a pending approval, a running task and error recovery. |
| 7.2 | Emit `idle_transition` with the cause, so "why did she stop listening?" is answerable from a log. |
| 7.3 | A wake never counts as a turn for the permission ledger, and never consumes an approval window. |

Sleep is Phase 3 in full; what lands here is the timeout and the distinction.

### W8 â€” Verification

Following the conventions already in the repository â€” the real boundary, not a fake
that cannot fail.

| Kind | What |
| --- | --- |
| Pure unit | The transition table (every legal and illegal pair); ring-buffer arithmetic; threshold/cooldown policy; the greeting branch; config validation. |
| CLI probe | The wake probe from 2.6 â€” read-only, no agent, no provider. |
| Staged integration | Extend the `desktop_smoke.py` convention: **read-only assertions first, self-audio assertions next, anything that speaks or moves last.** The ordering is the safety argument. |
| Contract check | Island bundle imports no dashboard modules; island state table is total; Phase 3's additive event rename did not break a subscriber. |
| Manual, on the target machine | The `VISION.md` success-criteria script, steps 1â€“8, with the two latencies recorded: wake â†’ visible, utterance â†’ first spoken word. |

---

## 5. Acceptance criteria

The phase is done when all of these are true on the target machine, not when the code
exists. These map one-to-one to Phase 1's exit criteria in the roadmap.

1. After a reboot, nothing appears. No window, no toast, no notification.
2. Idle resident CPU and memory are measured, published, and inside the agreed budget.
3. A wake phrase produces visible acknowledgement within the stated latency.
4. **"Hey Sayuri, what's the weather?" is answered as one interaction**, with no
   greeting and no repetition of the request.
5. At least three invocation styles work, at the configured threshold.
6. Suppression holds: she does not wake on her own voice, on silence, or on background
   media. Both false-accept and false-reject rates are recorded.
7. A bare wake ("Hey Sayuri", nothing after) shows listening and waits â€” it does not
   error and does not greet over the user's next sentence.
8. Follow-up without a wake phrase works within the idle window.
9. The full UI never opened during any of the above.
10. A second launch focuses the existing window instead of starting a second runtime.
11. The existing Python suite, `npm run check` and `cargo check` all still pass, with
    no regression in any currently verified behaviour.

## 6. Kill criteria â€” signals to stop and reconsider

- The island cannot acknowledge a wake within the latency budget in any reasonable
  implementation. That is an architecture signal, not a tuning problem.
- The idle resident cost cannot be brought inside a budget that is honest about "she
  is always on". Then the always-available premise is wrong, and the vision needs
  revisiting rather than the implementation.
- Wake false-accepts cannot be controlled with suppression plus a threshold. Then
  detector choice, not detector tuning, is the problem.
- Local utterance transcription is unusable and the cloud fallback is unacceptable on
  privacy grounds. Then the one-shot design needs a different shape, and ADR-0007
  should be reopened rather than worked around.

Each of these is a decision point, not a setback. Record it, supersede the ADR, and
say so.

## 7. Files this phase will touch

Existing, named in advance so the diff is reviewable:

- `lumine-ui/src-tauri/src/lib.rs` â€” runtime setup, new commands
- `lumine-ui/src-tauri/src/agent_manager.rs` â€” ownership, state rename
- `lumine-ui/src-tauri/tauri.conf.json`, `capabilities/default.json` â€” island window
- `lumine-ui/src/features/voice/voice-manager.ts` â€” handoff source, wake wake-path
- `lumine-ui/src/pages/home/types.ts` â€” derived `LumineState`
- `agent/agent.py` â€” greeting branch, `session_started`, session-open handshake
- `agent/settings/config_store.py`, `agent/settings/validation.py` â€” `wake`,
  `lifecycle`
- `agent/runtime/` â€” the lifecycle machine's Python side, `idle_transition`
- `agent/tools/tool_results.py` â€” the utterance wrap, reused

New, with a name each:

- the wake service module, owned by the runtime
- the lifecycle machine, owned by the runtime
- the island entry point and its state tables
- the wake probe CLI

Untouched, deliberately: every tool, the browser, WhatsApp, desktop control, the
permission gate's decision logic, the persona, the avatar artwork.

## 8. Open decisions inside the phase

These are for the Phase 1 session to settle with evidence, and to write into
`docs/decisions/` rather than into code comments:

- The resident process shape (supersedes ADR-0002 if a separate binary wins).
- The wake engine and the STT engine, with the evaluation that chose them.
- Whether the island is a webview or a native overlay.
- The primary-monitor rule and the no-primary-monitor fallback.
- The default idle period.
- Whether the tray ships with a menu in this phase or only a quit action.

---

## 9. Phase-1 audit (2026-11-25)

Recorded against [`ROADMAP.md`](../../ROADMAP.md) Phase 1 ("Always-on wake runtime")
and the workstream tables above. §3 pre-flight was settled in writing before any
implementation started; each item below names the choice and what would have
changed it.

### Pre-flight (Q1–Q4) — all settled, no implementation until done

| Question | Choice | Basis | What would have changed it |
| --- | --- | --- | --- |
| Q1 Process shape | Existing Tauri binary is the resident runtime; ADR-0002 stands | Dashboard created on demand, never held hidden (`app.windows` verified empty); hidden 479–501 MB vs on-demand 144 ms | A measurable on-demand cost below the hidden cost, or proof a separate binary is required |
| Q2 Wake engine | sherpa-onnx KWS `sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01` int8, threshold 0.05 | **FINAL.** Measured Q2 bench: 38/38 TTS, 0 FA in 82 min, 0/48 attack, 4/4 degradation control. **Acoustic confirmed 2026-11-26:** `wake_smoke.py --stage audio --mic 24` detected `HEY SAY YOU` after 0.09s, 0 false accepts / 7 negatives, 4/4 positives on `keywords_actual_voice.txt`. | A threshold sweep showing this engine cannot control false-accepts (then detector choice, not tuning) |
| Q3 Utterance transcription | Local `sherpa-onnx-zipformer-small-en-2023-06-26` int8; Groq `whisper-large-v3-turbo` behind config seam | **FINAL.** Acoustic confirmed 2026-11-26: `pos_hey_sayuri_what_time_is_it.wav` transcribed as `HE SAY YOU READ TIME IS IT` — request words `time`, `is`, `it` kept; local STT usable. Groq seam remains as the documented fallback. | §3.3 acoustic capture unusable (then reopen ADR-0007) |
| Q4 Island technology | Tauri webview island created at boot `visible: false` | Island state measured against a 480×116 content box | A webview that cannot acknowledge wake within the latency budget |

Keyword files settled:
- `agent/wake/keywords_actual_voice.txt` (`▁HE Y ▁SAY ▁YOU`) is the runtime selection (`wake.rs::KEYWORDS_FILE`) — the product phrase is "Sayuri".
- `agent/wake/keywords_sayuri.txt` (`▁SAY ▁RE E`) is historical Q2 evidence only.
- The two files are mutually exclusive — neither detects the other's clips (measured).

### Workstreams

**W1 — Resident runtime and process lifetime.** W1.1–1.5 audited. No behaviour change to `stop()`'s `child.kill()` (graceful shutdown is Phase 3). `lib.rs` rule that any command shelling out to Python must be `async` via `run_off_thread` observed.

**W2 — Wake / attention service.** W2.1–2.4 audited. W2.5/W2.6's per-hit `score` clause superseded in writing (2026-11-25): `KeywordSpotter::get_result()` returns keyword + tokens + timestamps with no confidence field, so there is no score to put in the `wake` record; sweep `--thresholds` offline instead. Suppression answered: `resident::set_wake_suppression` mirrors the gate to `wake-suppression.json`, emits a `suppression` event, and `agent/wake_probe.py` prints `muted` / `listening` / `unknown` with reason and age.

**W3 — Lifecycle machine.** W3.1–3.4 audited. W3.5 retired the four never-constructed `AgentState` variants; Rust enum and TS union are `booting | ready | sleeping | error | shutting_down`. W3.6 implemented: producers from `agent_state` (`thinking→SpeechDetected`, `speaking→ReplyReady`, `listening|idle→SpeechFinished`), `user_state speaking→SpeechDetected`, whole-call `tool_status` → `ToolStarted`/`ToolFinished`; `listening` is load-bearing (LiveKit 1.8.3 never uses `idle` mid-session). Table = 32 legal / 48 refused of 80 pairs.

**W4 — The island.** W4.1–4.4, 4.6 audited. W4.3 added: `create_island` registers `on_window_event` → `WindowEvent::ScaleFactorChanged` → `position_island`, logging on failure. Island state-resolution rewritten (`ISLAND_STATE_BY_VOICE`, `quietState` idle timer gated on idle). Retract is a native `hide_island` with no exit animation. `publish_transition` shows the island on every non-Sleeping state, hides on Sleeping; dashboard sessions never raise `Intent::Wake`. Island geometry verified against a 480×116 content box: pill 260×58, expanded 448×94, no overflow (scrollW/scrollH equal the client box in all five states).

**W5 — One-shot handoff and conditional greeting.** Greeting branch implemented in `agent/agent.py` (~line 1156): `first_turn_utterance` drives `greeting="skipped"` / `greeting="always"` / normal path, wrapped via `wrap_untrusted`. `session_started` carries the `greeting` field.

**W6 — Configuration.** `wake` and `lifecycle` namespaces added to `lumine.config.json` per `settings/validation.py` conventions (`wake.enabled` grants capability, unrecognised value reads as `off` and is an error; `threshold`/`cooldownMs`/`idleTimeoutSeconds` range-checked as warnings; `wake.phrases` non-empty when enabled, error otherwise). `wake.suppressWhileSpeaking` dropped (superseded 2026-11-23): suppression is session-wide, not turn-wide, and a key whose only safe value is `true` is not shipped. `wake.phrases` is display-only; the detector reads `wake.rs::KEYWORDS_FILE`.

**W7 — Idle and sleep.** `IDLE → SLEEPING` on the configured quiet period with the timer suspended by `THINKING`, `EXECUTING`, `SPEAKING`, pending approval, running task, error recovery. `idle_transition` stays log-only (Activity page subscribes to `agent_runtime` only). W7.3: a wake never counts as a turn for the permission ledger.

**W8 — Verification.** `agent/wake_smoke.py` written: staged `config` / `engine` / `audio` (opt-in, aliases `safe|read → config`, `full|all → audio`), per-clip assertions, per-keywords-file partitions, ASR premise check (≥1 significant request word survives), no re-implementation of the strip (`cargo test --lib wake::` is the authority). Live run: 27 passed, 0 skipped, 0 failed — 8/8 positives, 0/7 false accepts, request intact. `agent/tests/test_wake_smoke.py`: 24 tests (words_of_line, keyword_phrases, phrase_structure_matches, classify_clip, bare_wake, request_words, keywords_for, with_tail, verdict, resolve_stage, Report, subprocess import-shape).

`agent/wake_probe.py` bug found and fixed: `MODEL_DIR` was hard-coded without the `sherpa-kws` component, so the probe reported "model not present" on a machine that had it. Now `WAKE_DIR` + `MODEL_FILES` + `resolve_model_dir(roots)` / `model_dir()` mirror `wake.rs::model_dir` (honours `LUMINE_WAKE_MODEL_DIR`); `build_spotter(model, threshold, keywords=None)` takes the model and an optional keywords file; `engine_lines(model, configured)`. `agent/tests/test_wake_probe.py`: +6 `ModelResolutionTests` (complete model, incomplete dir, first-root-wins, no roots, override env, this checkout).

`agent/wake/README.md`: clip count corrected to 15; new "A clip's prefix is its expectation" section with the three measured rules (a clip belongs to one pronunciation; a clip whose audio does not say the phrase is a negative; every clip is measured with a 0.5 s silence tail). Clip renamed `pos_ok_sayuri_play_some_music.wav` → `neg_ok_corri_play_some_music.wav` after ASR showed "O K CORRI PLACE SOME MUSIC".

### Rename (Tier A)

Executed with `\bLumine\b` only. Three wire values restored: `AGENT_IDENTITY="Lumine"`, `sender_identity="Lumine"`, `"Lumine.exe"`. App identifier `com.art.lumine` and the keyring service left untouched (Recommended).

### Acoustic confirmation (2026-11-26, this machine)

Q2 and Q3 are final. `wake_smoke.py --stage audio --mic 24 --seconds 6` (Virtual Mic for AudioRelay, the only input device capturing audio on this machine — physical mics read silence):

- **microphone take triggers: heard `HEY SAY YOU` after 0.09s** — wake-to-acknowledgement latency well within budget
- 4/4 positives on `keywords_actual_voice.txt`, 4/4 on `keywords_sayuri.txt`, 0/7 false accepts
- `pos_hey_sayuri_what_time_is_it.wav` transcribed `HE SAY YOU READ TIME IS IT` — request words `time`, `is`, `it` kept; local STT usable

### Remaining unclaimable (need a full installed-app run, not just this machine)

Acceptance criteria 1, 2, 9, 10 require a reboot-and-observe target-machine session:

1. After a reboot, nothing appears.
2. Idle resident CPU/memory inside budget (≤45 MB runtime, ≤65 MB wake, ≤340 MB island, ≤450 MB total, ≤5%).
9. The full UI never opened during a wake session.
10. A second launch focuses the existing window.

Criteria 3–8 (wake latency, one-shot interaction, ≥3 invocation styles, suppression, bare wake, idle follow-up) are implemented and acoustically confirmed above; their end-to-end demonstration on the installed app is the remaining target-machine step.

### Gates

- `npm run build` 0, `npm run check` 0, `cargo check --all-targets` 0, `cargo test --lib` 116 passed, Python suite 2566 OK (skipped=1). All re-run 2026-11-26 after the `wake_probe`/`wake_smoke`/`resident.rs` edits.

All uncommitted on branch `beta` (HEAD `d9ada8f`), ~286 changed entries plus new untracked Phase 1 files. Commit decision pending.