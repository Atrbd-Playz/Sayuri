use serde::Serialize;
use serde_json::Value;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum CompanionState {
    #[default]
    Sleeping,
    Waking,
    Listening,
    Thinking,
    Executing,
    Speaking,
    Idle,
    Error,
}

/// What somebody wants to happen next.
///
/// Every variant has a producer except the two recovery ones. `Wake` comes from
/// the spotter; `UtteranceHandedOff` from a captured request being transcribed;
/// `Sleep` from the idle timeout and the tray; and the five turn intents
/// (`SpeechDetected`, `ToolStarted`, `ToolFinished`, `ReplyReady`,
/// `SpeechFinished`) from the worker's own record stream through
/// [`intent_for_record`]. `Error` and `Recover` are still waiting for the
/// failure path to be wired to this machine.
///
/// They are declared as intents rather than as direct state writes because the
/// table in `transition` is the whole of ADR-0005's "one authority": a state
/// machine whose transitions get invented at each call site is two state
/// machines, and the island would be reading the second one.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Intent {
    Wake,
    UtteranceHandedOff,
    SpeechDetected,
    ToolStarted,
    ToolFinished,
    ReplyReady,
    SpeechFinished,
    Sleep,
    Error,
    Recover,
}

#[derive(Clone, Debug, Serialize)]
pub struct LifecycleTransition {
    pub from: CompanionState,
    pub to: CompanionState,
    pub cause: &'static str,
}

pub fn transition(state: CompanionState, intent: Intent) -> Option<(CompanionState, &'static str)> {
    use CompanionState::*;
    use Intent::*;
    match (state, intent) {
        (Sleeping, Wake) => Some((Waking, "wake")),
        (Waking, UtteranceHandedOff) => Some((Listening, "utterance_handed_off")),
        (Listening, SpeechDetected) => Some((Thinking, "speech_detected")),
        // `Speaking` is here because a tool call can be decided in the middle of
        // a reply — the follow-up tool of a turn that already started talking.
        (Listening | Thinking | Speaking, ToolStarted) => Some((Executing, "tool_started")),
        (Executing, ToolFinished) => Some((Speaking, "tool_finished")),
        // `Listening` is here because the reply can start before a thinking
        // state was ever observed: LiveKit goes straight to `speaking` when a
        // greeting is generated on a session that has only just opened.
        (Listening | Thinking | Executing, ReplyReady) => Some((Speaking, "reply_ready")),
        // `Thinking` and `Executing` are here because a turn can end without a
        // reply — a cancelled turn, or a tool that failed after the model had
        // nothing more to say. She has stopped producing either way, and the
        // idle timeout, not this arm, is what decides when she sleeps.
        (Thinking | Executing | Speaking, SpeechFinished) => Some((Idle, "speech_finished")),
        (Idle, SpeechDetected) => Some((Thinking, "speech_detected")),
        // Written out rather than guarded as `(_, SpeechFinished) if state ==
        // Idle`, which is the same match and read as a typo. A finished reply
        // that never reached `Speaking` still leaves her idle, not asleep: the
        // idle timeout is what decides when she sleeps, and cutting that short
        // here would make the "return to sleep after" setting partly a lie.
        (Idle, SpeechFinished) => Some((Idle, "speech_finished")),
        (_, Sleep) => Some((Sleeping, "sleep")),
        (_, Intent::Error) => Some((CompanionState::Error, "error")),
        (CompanionState::Error, Intent::Recover) => Some((CompanionState::Sleeping, "recovered")),
        _ => None,
    }
}

/// Which intent, if any, one worker record implies.
///
/// ADR-0005 says the companion lifecycle has **one** authority. The worker's
/// event stream is the only thing that knows a turn started, a tool ran and a
/// reply finished, so this is the single translation from that stream into the
/// machine. It is pure and lives here so it can be tested without a room, and
/// so no call site can invent its own reading of a record.
///
/// Three record families carry evidence, and each maps onto an intent that
/// already existed:
///
/// - `agent_state` — LiveKit's own agent state. `thinking` means the request is
///   being processed, `speaking` means a reply has begun, and `listening` (or
///   `idle`) means she has stopped producing and is waiting again, which is
///   exactly what `SpeechFinished` means. `listening` is the load-bearing one:
///   on this LiveKit version a session settles in `listening` after a reply and
///   only ever reports `idle` around teardown, so mapping `idle` alone would
///   leave the machine stuck in `Speaking` for the rest of the conversation.
/// - `user_state` — `speaking` is the user's turn starting. `listening` says
///   nothing new (the room being quiet is not an event).
/// - `tool_status` — but **only the whole-call bracket**. A task plan's step
///   records also say `tool_status` and also carry a status; they are progress
///   inside one call, and reading them as tool starts would move the companion
///   five times for one plan. A step is the only shape carrying `action` (its
///   `id` is `"{tool}.{action}"`), and a plan's own bracket carries `taskId`,
///   so either field present means "not a tool call".
///
/// Anything else — `latency`, `emotion`, `session_usage`, a step record — has no
/// opinion about the companion, and `None` is how it says so.
pub fn intent_for_record(record: &Value) -> Option<Intent> {
    match record.get("type")?.as_str()? {
        "agent_state" => match record.get("state")?.as_str()? {
            "thinking" => Some(Intent::SpeechDetected),
            "speaking" => Some(Intent::ReplyReady),
            "listening" | "idle" => Some(Intent::SpeechFinished),
            _ => None,
        },
        "user_state" => match record.get("state")?.as_str()? {
            "speaking" => Some(Intent::SpeechDetected),
            _ => None,
        },
        "tool_status" => {
            if record.get("action").is_some() || record.get("taskId").is_some() {
                return None;
            }
            match record.get("status")?.as_str()? {
                "started" => Some(Intent::ToolStarted),
                "completed" | "failed" => Some(Intent::ToolFinished),
                _ => None,
            }
        }
        _ => None,
    }
}

#[derive(Debug, Default)]
pub struct Lifecycle {
    state: CompanionState,
}

impl Lifecycle {
    pub fn new() -> Self {
        Self {
            state: CompanionState::Sleeping,
        }
    }

    /// The current state, for a caller that needs to read it rather than move it.
    pub fn state(&self) -> CompanionState {
        self.state
    }

    pub fn apply(&mut self, intent: Intent) -> Option<LifecycleTransition> {
        let from = self.state;
        let (to, cause) = transition(from, intent)?;
        self.state = to;
        Some(LifecycleTransition { from, to, cause })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL_STATES: [CompanionState; 8] = [
        CompanionState::Sleeping,
        CompanionState::Waking,
        CompanionState::Listening,
        CompanionState::Thinking,
        CompanionState::Executing,
        CompanionState::Speaking,
        CompanionState::Idle,
        CompanionState::Error,
    ];

    const ALL_INTENTS: [Intent; 10] = [
        Intent::Wake,
        Intent::UtteranceHandedOff,
        Intent::SpeechDetected,
        Intent::ToolStarted,
        Intent::ToolFinished,
        Intent::ReplyReady,
        Intent::SpeechFinished,
        Intent::Sleep,
        Intent::Error,
        Intent::Recover,
    ];

    /// The whole machine, written out by hand as the spec.
    ///
    /// 32 of the 80 (state, intent) pairs are legal; the other 48 must be
    /// refused. This is deliberately *not* derived from `transition` — a table
    /// read back off the implementation asserts nothing — so a change to one
    /// side without the other fails here rather than shipping a state machine
    /// nobody re-read.
    const LEGAL: &[(CompanionState, Intent, CompanionState, &str)] = &[
        // Sleeping.
        (CompanionState::Sleeping, Intent::Wake, CompanionState::Waking, "wake"),
        (CompanionState::Sleeping, Intent::Sleep, CompanionState::Sleeping, "sleep"),
        (CompanionState::Sleeping, Intent::Error, CompanionState::Error, "error"),
        // Waking.
        (CompanionState::Waking, Intent::UtteranceHandedOff, CompanionState::Listening, "utterance_handed_off"),
        (CompanionState::Waking, Intent::Sleep, CompanionState::Sleeping, "sleep"),
        (CompanionState::Waking, Intent::Error, CompanionState::Error, "error"),
        // Listening.
        (CompanionState::Listening, Intent::SpeechDetected, CompanionState::Thinking, "speech_detected"),
        (CompanionState::Listening, Intent::ToolStarted, CompanionState::Executing, "tool_started"),
        (CompanionState::Listening, Intent::ReplyReady, CompanionState::Speaking, "reply_ready"),
        (CompanionState::Listening, Intent::Sleep, CompanionState::Sleeping, "sleep"),
        (CompanionState::Listening, Intent::Error, CompanionState::Error, "error"),
        // Thinking.
        (CompanionState::Thinking, Intent::ToolStarted, CompanionState::Executing, "tool_started"),
        (CompanionState::Thinking, Intent::ReplyReady, CompanionState::Speaking, "reply_ready"),
        (CompanionState::Thinking, Intent::SpeechFinished, CompanionState::Idle, "speech_finished"),
        (CompanionState::Thinking, Intent::Sleep, CompanionState::Sleeping, "sleep"),
        (CompanionState::Thinking, Intent::Error, CompanionState::Error, "error"),
        // Executing.
        (CompanionState::Executing, Intent::ToolFinished, CompanionState::Speaking, "tool_finished"),
        (CompanionState::Executing, Intent::ReplyReady, CompanionState::Speaking, "reply_ready"),
        (CompanionState::Executing, Intent::SpeechFinished, CompanionState::Idle, "speech_finished"),
        (CompanionState::Executing, Intent::Sleep, CompanionState::Sleeping, "sleep"),
        (CompanionState::Executing, Intent::Error, CompanionState::Error, "error"),
        // Speaking.
        (CompanionState::Speaking, Intent::ToolStarted, CompanionState::Executing, "tool_started"),
        (CompanionState::Speaking, Intent::SpeechFinished, CompanionState::Idle, "speech_finished"),
        (CompanionState::Speaking, Intent::Sleep, CompanionState::Sleeping, "sleep"),
        (CompanionState::Speaking, Intent::Error, CompanionState::Error, "error"),
        // Idle.
        (CompanionState::Idle, Intent::SpeechDetected, CompanionState::Thinking, "speech_detected"),
        (CompanionState::Idle, Intent::SpeechFinished, CompanionState::Idle, "speech_finished"),
        (CompanionState::Idle, Intent::Sleep, CompanionState::Sleeping, "sleep"),
        (CompanionState::Idle, Intent::Error, CompanionState::Error, "error"),
        // Error. `Recover` is the only way out of it that is not a sleep.
        (CompanionState::Error, Intent::Recover, CompanionState::Sleeping, "recovered"),
        (CompanionState::Error, Intent::Sleep, CompanionState::Sleeping, "sleep"),
        (CompanionState::Error, Intent::Error, CompanionState::Error, "error"),
    ];

    fn legal_for(state: CompanionState, intent: Intent) -> Option<(CompanionState, &'static str)> {
        LEGAL
            .iter()
            .find(|(from, candidate, _, _)| *from == state && *candidate == intent)
            .map(|(_, _, to, cause)| (*to, *cause))
    }

    /// Every pair the table says is legal happens, with the cause it names.
    #[test]
    fn every_legal_transition_in_the_table_happens() {
        assert_eq!(LEGAL.len(), 32, "the table drifted; recount it against `transition`");
        for (state, intent, to, cause) in LEGAL {
            assert_eq!(
                transition(*state, *intent),
                Some((*to, *cause)),
                "{state:?} + {intent:?} should move to {to:?} with cause {cause:?}"
            );
        }
    }

    /// Every pair the table does *not* name is refused.
    ///
    /// This is the half that earns its keep: 48 refusals, checked exhaustively,
    /// so adding an arm to `transition` without adding it here fails the build.
    #[test]
    fn every_pair_not_in_the_table_is_refused() {
        let mut refused = 0;
        for state in ALL_STATES {
            for intent in ALL_INTENTS {
                if legal_for(state, intent).is_none() {
                    refused += 1;
                    assert_eq!(
                        transition(state, intent),
                        None,
                        "{state:?} + {intent:?} is not in the table and must be refused"
                    );
                }
            }
        }
        assert_eq!(refused, 48, "32 legal + 48 refused must be all 80 pairs");
    }

    /// **Wake during an approval, and during `EXECUTING`.**
    ///
    /// A pending permission card has no companion state of its own yet — the
    /// card is Phase 2 presentation — so the nearest case the machine can
    /// express is `EXECUTING`, which is where a gated act sits while it waits.
    /// Wake must not pull her out of it: only a sleeping companion wakes, and
    /// the detector is muted for the whole session anyway (ADR-0009), so this
    /// is the second layer rather than the only one.
    #[test]
    fn wake_during_executing_or_any_live_state_is_refused() {
        for state in ALL_STATES {
            let expected = if state == CompanionState::Sleeping {
                Some((CompanionState::Waking, "wake"))
            } else {
                None
            };
            assert_eq!(
                transition(state, Intent::Wake),
                expected,
                "wake from {state:?} should be refused unless she is asleep"
            );
        }
    }

    /// **Sleep during `SPEAKING`.**
    ///
    /// Legal, and deliberately so: the tray's Quit and the idle timeout both
    /// arrive from outside the turn, and a sleep that was refused because she
    /// happened to be mid-sentence would be a sleep the user cannot trigger.
    /// The reply is cut short — that is the cost, and it is the same cost the
    /// idle timeout already pays.
    #[test]
    fn sleep_during_speaking_is_allowed_and_names_its_cause() {
        assert_eq!(
            transition(CompanionState::Speaking, Intent::Sleep),
            Some((CompanionState::Sleeping, "sleep"))
        );
    }

    /// **Error during `WAKING`**, plus the only way back out of `Error`.
    #[test]
    fn error_during_waking_is_allowed_and_recover_leaves_error_only() {
        assert_eq!(
            transition(CompanionState::Waking, Intent::Error),
            Some((CompanionState::Error, "error"))
        );
        for state in ALL_STATES {
            let expected = if state == CompanionState::Error {
                Some((CompanionState::Sleeping, "recovered"))
            } else {
                None
            };
            assert_eq!(
                transition(state, Intent::Recover),
                expected,
                "recover from {state:?} should only work out of Error"
            );
        }
    }

    /// A finished reply that never reached `Speaking` leaves her idle, not
    /// asleep — the idle timeout decides when she sleeps, and cutting that
    /// short here would make "return to sleep after" partly a lie.
    #[test]
    fn speech_finished_while_idle_stays_idle() {
        assert_eq!(
            transition(CompanionState::Idle, Intent::SpeechFinished),
            Some((CompanionState::Idle, "speech_finished"))
        );
    }

    #[test]
    fn wake_handoff_idle_sleep_cycle() {
        let mut lifecycle = Lifecycle::new();
        assert_eq!(
            lifecycle.apply(Intent::Wake).unwrap().to,
            CompanionState::Waking
        );
        assert_eq!(
            lifecycle.apply(Intent::UtteranceHandedOff).unwrap().to,
            CompanionState::Listening
        );
        assert_eq!(
            lifecycle.apply(Intent::SpeechDetected).unwrap().to,
            CompanionState::Thinking
        );
        assert_eq!(
            lifecycle.apply(Intent::ReplyReady).unwrap().to,
            CompanionState::Speaking
        );
        assert_eq!(
            lifecycle.apply(Intent::SpeechFinished).unwrap().to,
            CompanionState::Idle
        );
        assert_eq!(
            lifecycle.apply(Intent::Sleep).unwrap().to,
            CompanionState::Sleeping
        );
    }

    #[test]
    fn illegal_transition_is_rejected() {
        let mut lifecycle = Lifecycle::new();
        assert!(lifecycle.apply(Intent::SpeechFinished).is_none());
    }

    // ---- W3.6: the worker's records are a producer, not a second machine ----

    fn record(json: &str) -> Value {
        serde_json::from_str(json).expect("test record must parse")
    }

    #[test]
    fn agent_state_records_name_the_turn_intents() {
        assert_eq!(
            intent_for_record(&record(r#"{"type":"agent_state","state":"thinking"}"#)),
            Some(Intent::SpeechDetected)
        );
        assert_eq!(
            intent_for_record(&record(r#"{"type":"agent_state","state":"speaking"}"#)),
            Some(Intent::ReplyReady)
        );
        // `listening` is the one that matters: this LiveKit version settles here
        // after a reply rather than in `idle` (see the function's doc comment).
        assert_eq!(
            intent_for_record(&record(r#"{"type":"agent_state","state":"listening"}"#)),
            Some(Intent::SpeechFinished)
        );
        assert_eq!(
            intent_for_record(&record(r#"{"type":"agent_state","state":"idle"}"#)),
            Some(Intent::SpeechFinished)
        );
        assert_eq!(
            intent_for_record(&record(r#"{"type":"agent_state","state":"initializing"}"#)),
            None
        );
    }

    #[test]
    fn user_state_only_reacts_to_the_user_starting_to_speak() {
        assert_eq!(
            intent_for_record(&record(r#"{"type":"user_state","state":"speaking"}"#)),
            Some(Intent::SpeechDetected)
        );
        assert_eq!(
            intent_for_record(&record(r#"{"type":"user_state","state":"listening"}"#)),
            None
        );
    }

    #[test]
    fn a_whole_tool_call_is_a_tool_intent_and_a_step_is_not() {
        // The exact shape `runtime_events._publish` writes for a call.
        let started = record(
            r#"{"type":"tool_status","id":"call_1","name":"get_weather","tool":"get_weather","status":"started"}"#,
        );
        assert_eq!(intent_for_record(&started), Some(Intent::ToolStarted));
        let completed = record(
            r#"{"type":"tool_status","id":"call_1","name":"get_weather","tool":"get_weather","status":"completed"}"#,
        );
        assert_eq!(intent_for_record(&completed), Some(Intent::ToolFinished));
        let failed = record(
            r#"{"type":"tool_status","id":"call_1","name":"get_weather","tool":"get_weather","status":"failed"}"#,
        );
        assert_eq!(intent_for_record(&failed), Some(Intent::ToolFinished));

        // A step record: progress inside a call, carrying `action`.
        let step = record(
            r#"{"type":"tool_status","id":"send_whatsapp.open","name":"send_whatsapp","action":"open","status":"started"}"#,
        );
        assert_eq!(intent_for_record(&step), None);
        // A task plan's own bracket, carrying `taskId`.
        let plan = record(
            r#"{"type":"tool_status","id":"t1","name":"run_task","taskId":"t1","status":"started"}"#,
        );
        assert_eq!(intent_for_record(&plan), None);
    }

    #[test]
    fn records_with_no_opinion_are_ignored() {
        for json in [
            r#"{"type":"latency","stage":"agent_state"}"#,
            r#"{"type":"emotion","emotion":"happy"}"#,
            r#"{"type":"session_usage","total_tokens":10}"#,
            r#"{"type":"tool_status"}"#,
            r#"{"type":"agent_state"}"#,
            r#"{"state":"speaking"}"#,
        ] {
            assert_eq!(intent_for_record(&record(json)), None, "{json}");
        }
    }

    /// One real session, replayed as records, from a wake to a waiting companion.
    ///
    /// The first half is what a **dashboard** session relies on: the machine
    /// starts `Sleeping`, and the first thing a joined room says is
    /// `agent_state: listening`. That must be refused, or opening the dashboard
    /// would raise the island over it.
    #[test]
    fn a_worker_session_walks_the_machine_and_a_dashboard_room_cannot_move_it() {
        let mut lifecycle = Lifecycle::new();

        for json in [
            r#"{"type":"agent_state","state":"initializing"}"#,
            r#"{"type":"agent_state","state":"listening"}"#,
            r#"{"type":"user_state","state":"speaking"}"#,
        ] {
            if let Some(intent) = intent_for_record(&record(json)) {
                assert!(
                    lifecycle.apply(intent).is_none(),
                    "{json} must not move a sleeping companion"
                );
            }
        }
        assert_eq!(lifecycle.state(), CompanionState::Sleeping);

        // A wake, then the same session for real.
        assert_eq!(lifecycle.apply(Intent::Wake).unwrap().to, CompanionState::Waking);
        assert_eq!(
            lifecycle.apply(Intent::UtteranceHandedOff).unwrap().to,
            CompanionState::Listening
        );

        let walk = [
            (r#"{"type":"user_state","state":"speaking"}"#, CompanionState::Thinking),
            (r#"{"type":"agent_state","state":"thinking"}"#, CompanionState::Thinking),
            (r#"{"type":"agent_state","state":"speaking"}"#, CompanionState::Speaking),
            (r#"{"type":"agent_state","state":"listening"}"#, CompanionState::Idle),
        ];
        for (json, expected) in walk {
            let intent = intent_for_record(&record(json)).expect(json);
            if let Some(transition) = lifecycle.apply(intent) {
                assert_eq!(transition.to, expected, "{json}");
            }
            assert_eq!(lifecycle.state(), expected, "{json}");
        }
    }

    #[test]
    fn a_tool_call_moves_her_to_executing_and_a_step_record_does_not() {
        let mut lifecycle = Lifecycle::new();
        lifecycle.apply(Intent::Wake).unwrap();
        lifecycle.apply(Intent::UtteranceHandedOff).unwrap();
        lifecycle.apply(Intent::SpeechDetected).unwrap();

        assert_eq!(
            lifecycle.apply(Intent::ToolStarted).unwrap().to,
            CompanionState::Executing
        );
        // The steps inside the call are ignored, so one plan moves her once.
        assert_eq!(
            intent_for_record(&record(
                r#"{"type":"tool_status","name":"run_task","action":"observe","status":"started"}"#
            )),
            None
        );
        assert_eq!(
            lifecycle.apply(Intent::ToolFinished).unwrap().to,
            CompanionState::Speaking
        );
        let finished = intent_for_record(&record(r#"{"type":"agent_state","state":"listening"}"#))
            .expect("listening names the end of a reply");
        assert_eq!(
            lifecycle.apply(finished).unwrap().to,
            CompanionState::Idle
        );
    }
}
