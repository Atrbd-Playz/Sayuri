import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useLumineVoice } from "../features/voice/useLumineVoice";
import type { LumineVoiceStatus } from "../features/voice/voice-manager";

export type IslandState =
  | "SLEEPING"
  | "WAKING"
  | "LISTENING"
  | "THINKING"
  | "EXECUTING"
  | "SPEAKING"
  | "IDLE"
  | "ERROR";

const stateCopy: Record<IslandState, { title: string; detail: string }> = {
  SLEEPING: { title: "Sayu", detail: "Ready when you are" },
  WAKING: { title: "I'm here", detail: "Getting ready to listen" },
  LISTENING: { title: "Listening", detail: "Go ahead, I'm with you" },
  THINKING: { title: "Thinking", detail: "Putting it together" },
  EXECUTING: { title: "On it", detail: "Taking care of that now" },
  SPEAKING: { title: "Speaking", detail: "Here's what I found" },
  IDLE: { title: "I'm here", detail: "What else can I help with?" },
  ERROR: { title: "A little hiccup", detail: "I couldn't finish that just now" },
};

type WakeEvent = {
  phrase: string;
  utteranceCaptured: boolean;
  utteranceText?: string;
  durationMs: number;
  idleTimeoutSeconds: number;
};

/**
 * How long after the last tool record the worker is still considered busy.
 *
 * The number is the stage ledger's own `LIVE_MS`, which is itself the worker's
 * task budget: a running entry that has said nothing for 90 seconds is not
 * running any more, and the ledger sweeps it for the same reason. Two surfaces
 * agreeing on one budget matters more than sharing the constant — this bundle
 * must not import the dashboard's modules — so it is restated here with its
 * source named rather than reached for.
 *
 * It is a *grace*, not a lock: records arrive interleaved, so a silent gap
 * inside a long step would otherwise start the clock in the middle of work.
 */
const TOOL_QUIET_GRACE_MS = 90_000;

/**
 * Voice status -> what the island shows, for the states the connection knows
 * better than the lifecycle.
 *
 * `null` means **"the lifecycle has the better answer"**, and that is the whole
 * point of the map: the lifecycle is the companion's own state (ADR-0005), so it
 * is what the island renders whenever it has something to say. The non-null
 * entries are the two facts a worker record cannot report.
 *
 * - `speaking` is the audio element's own fact. The lifecycle reaches `SPEAKING`
 *   from the worker's `agent_state` record, a beat before the first frame is
 *   audible; this reaches it when a track is actually attached and playing.
 * - `error` is the room's failure, which is a connection fact.
 *
 * `listening` is deliberately `null` and used to be the default, which was the
 * bug this replaces: a joined room sits in `listening` for most of a
 * conversation, **including the seconds she is thinking**, so the island said
 * "Go ahead, I'm with you" while she was working — an invitation to speak again
 * at the one moment it would interrupt her. `THINKING` and `EXECUTING` have no
 * voice-side producer at all (plan W3.6 put them on the lifecycle), so
 * preferring the connection made them unreachable.
 *
 * `thinking` is mapped even though nothing produces it today, so a future
 * producer cannot be silently ignored. `connected`, `ending` and `disconnected`
 * defer to the lifecycle: it is what knows whether she is awake at all.
 */
const ISLAND_STATE_BY_VOICE: Record<LumineVoiceStatus, IslandState | null> = {
  disconnected: null,
  connecting: "WAKING",
  initializing: "WAKING",
  connected: null,
  listening: null,
  thinking: "THINKING",
  speaking: "SPEAKING",
  ending: null,
  error: "ERROR",
};

export function Island() {
  const [state, setState] = useState<IslandState>("SLEEPING");
  const [manuallyOpen, setManuallyOpen] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [idleTimeoutSeconds, setIdleTimeoutSeconds] = useState(45);
  /**
   * Until when the quiet clock is suspended, as an epoch millisecond.
   *
   * Plan W7.1 requires the idle timer to be suspended by "a pending approval"
   * and "a running task" as well as by voice state, and voice state alone
   * cannot name either. While the worker waits for an answer it has stopped
   * speaking, so the room is back in `listening` and the clock runs — and the
   * gate allows 60 seconds for that answer against a quiet period that defaults
   * to 45. The session was therefore put to sleep **under a question the user
   * was still deciding**: `voice.stop()`, then `sleep_companion`, then the
   * approval card swept by the dashboard's `!session.isActive` effect. An
   * "Allow" pressed a moment later landed in a room that no longer existed,
   * which is the "I approved and nothing happened" shape of failure.
   *
   * Always a bounded future timestamp, never a latch. An approval contributes
   * its own `expiresAt`; tool activity contributes a fixed grace. Both expire
   * on their own, so nothing here can leave the companion permanently
   * unsleepable — the failure mode of a `pending` flag that nothing clears.
   */
  const [quietBlockedUntil, setQuietBlockedUntil] = useState(0);
  /**
   * Bumped when `quietBlockedUntil` passes.
   *
   * Without it the clock would have to poll to notice the block expiring; with
   * it, the effect below runs once more at exactly the moment the answer
   * matters and arms the real timer.
   */
  const [quietTick, setQuietTick] = useState(0);
  /**
   * Whether the quiet clock is currently held, and what is holding it
   * (plan W7.2, ADR-0008 #6).
   *
   * A ref rather than state because nothing renders it: its only job is to
   * let the timer effect below notice a *flip*, so exactly one `idle_clock`
   * record goes out per hold rather than one per re-render. The reason is
   * captured where the hold starts — the two writers of `quietBlockedUntil`
   * are the approval handler and the tool handler, and each names itself
   * here, so the record answers "held for what?" rather than "held".
   *
   * Reset silently when the session ends, never emitted as `resumed`: a
   * resumed clock would claim a timer is running when there is no session
   * left to time, and the sleep that ends the session is its own explanation.
   */
  const clockSuspendedRef = useRef(false);
  const quietReasonRef = useRef<string | null>(null);
  /**
   * What the user said this exchange, and what Sayu said back (plan W4.5).
   *
   * Two strings rather than a message list: the island draws one
   * acknowledgement and one current reply, not a transcript. `heard` is seeded
   * from the wake utterance — the words the detector already transcribed — and
   * then follows the room's own `user` messages; `exchange` follows `lumine`.
   * A user message clears `exchange`, because an answer that has not been
   * given yet must not leave the previous one on screen under "Thinking".
   *
   * Cleared on `lifecycle_state -> SLEEPING` rather than on
   * `!voice.isActive`: `voice.start()` is async, so the snapshot flips back
   * for a moment while a wake-started session is still coming up, and
   * clearing there would erase the acknowledgement the user is watching for.
   */
  const [heard, setHeard] = useState<string | null>(null);
  const [exchange, setExchange] = useState<string | null>(null);
  const voice = useLumineVoice({
    onMessage: (message) => {
      const text = message.content.trim();
      if (message.role === "user") {
        setHeard(text || null);
        setExchange(null);
      } else if (message.role === "lumine") {
        setExchange(text || null);
      }
    },
    // A streaming update carries the whole message (`voice-manager` passes the
    // record), so `role` arrives with the new text; a changes object without
    // one says nothing about which side of the exchange moved, and is dropped.
    onUpdateMessage: (_id, changes) => {
      if (typeof changes.content !== "string") return;
      const text = changes.content.trim();
      if (changes.role === "user") {
        setHeard(text || null);
        setExchange(null);
      } else if (changes.role === "lumine") {
        setExchange(text || null);
      }
    },
    // Both of these exist to answer one question the voice state cannot: is she
    // waiting on something? See `quietBlockedUntil` above.
    onPermission: (request) => {
      // Epoch seconds. `0` means the worker sent no deadline, not "never" — the
      // same reading `PermissionCard` gives it — and blocking on a deadline we
      // do not have would be the permanently-unsleepable failure this design
      // avoids. A deadline-less request therefore suspends nothing.
      if (request.expiresAt > 0) {
        quietReasonRef.current = "pending approval";
        setQuietBlockedUntil((current) => Math.max(current, request.expiresAt * 1000));
      }
    },
    // Every record, not only the bracket: a progress step is as much "still
    // working" as the call it belongs to, and the ledger joins on the same
    // stream. Each one pushes the horizon out, so a task with a sixty-second
    // silent step is not put to sleep in the middle of it.
    onToolActivity: () => {
      quietReasonRef.current = "tool activity";
      setQuietBlockedUntil((current) => Math.max(current, Date.now() + TOOL_QUIET_GRACE_MS));
    },
    onError: setVoiceError,
  });
  const voiceActive = useRef(false);
  const voiceStarting = useRef(false);

  /**
   * What the island draws, decided here rather than at the render.
   *
   * It is needed by the quiet-clock effect below as well as by the markup, and
   * the effect's dependency array is evaluated before the markup's declarations
   * would be — so the derivation sits above both.
   */
  const visibleState: IslandState = voiceError
    ? "ERROR"
    : // `??` rather than a second condition: `null` from the map *means* "ask the
      // lifecycle", and a lifecycle that is still `SLEEPING` is a real answer.
      ISLAND_STATE_BY_VOICE[voice.state] ?? state;
  const expanded = manuallyOpen || visibleState !== "SLEEPING";
  const copy = stateCopy[visibleState];
  /**
   * Whether she is genuinely idle, which is the only time the quiet clock runs.
   *
   * Plan W7.1 names what suspends it: `THINKING`, `EXECUTING`, `SPEAKING`, a
   * pending approval, a running task, error recovery. The last three are the
   * `quietBlockedUntil` horizon; the first three are this — and before the
   * lifecycle drove the island, `THINKING` could not suspend anything, because
   * the room reports `listening` while the worker is thinking and the timer
   * keyed off the room. A slow thought could therefore put her to sleep
   * mid-turn, which is the one moment the timeout must not fire.
   */
  const quietState = visibleState === "LISTENING" || visibleState === "IDLE";

  useEffect(() => {
    const previous = voiceActive.current;
    voiceActive.current = voice.isActive;
    // A session that ended without anybody putting her to sleep (plan W7.2):
    // a room that dropped, a failure mid-connect, a stop from the dashboard.
    // The lifecycle would otherwise sit at `LISTENING` for ever — the island
    // renders "Listening", and the idle timer never re-arms because it
    // requires `voice.isActive`. A sleep that already happened (the timer
    // fired first) returns without a record, so the cause stays the one that
    // actually occurred.
    //
    // Never allowed to reject: this runs in the teardown path, and a failure
    // here must not disturb the session it is reporting the end of.
    if (previous && !voice.isActive) {
      void invoke("sleep_companion", { cause: "room_teardown" }).catch(() => undefined);
    }
  }, [voice.isActive]);

  /**
   * Report each flip of the quiet clock (plan W7.2, ADR-0008 #6).
   *
   * Runs on the same inputs as the clock itself — the horizon, the tick that
   * re-arms it, and whether there is a session to run — so a hold that expires
   * while she is speaking is still reported when the state comes back around,
   * and a hold that never produces a re-render is caught by `quietTick`.
   */
  useEffect(() => {
    const suspended = quietBlockedUntil > Date.now();
    if (suspended === clockSuspendedRef.current) return;
    clockSuspendedRef.current = suspended;
    if (!suspended) quietReasonRef.current = null;
    if (!voice.isActive) {
      // The session ended with the clock held: reset silently, never as
      // `resumed`. A resumed clock would claim a timer is running when there
      // is no session left to time, and the sleep that ended the session is
      // already its own explanation.
      return;
    }
    void invoke("idle_clock", {
      action: suspended ? "suspended" : "resumed",
      reason: suspended ? quietReasonRef.current ?? undefined : undefined,
    }).catch(() => undefined);
  }, [quietBlockedUntil, quietTick, voice.isActive, voice.state]);

  // A finished session owes the next one a clean clock. Without this a stale
  // horizon from a task in the previous call would silently lengthen the first
  // quiet period of the next wake.
  useEffect(() => {
    if (!voice.isActive) setQuietBlockedUntil(0);
  }, [voice.isActive]);

  useEffect(() => {
    // `quietState` rather than `voice.state === "listening"`: the lifecycle is
    // what knows she is thinking or running a tool, and the room reports
    // `listening` through all of it (see `quietState` above). With the room's
    // answer alone, a slow thought could reach this timer and sleep her
    // mid-turn — the one moment the timeout must never fire.
    if (!voice.isActive || !quietState || idleTimeoutSeconds === 0) return;

    const now = Date.now();
    if (quietBlockedUntil > now) {
      // Something is still outstanding — an approval nobody has answered, or a
      // tool that has not reported back. Re-armed once at the moment it clears
      // rather than polled: `quietTick` is the only thing that changes, so the
      // effect runs again exactly when the answer matters and nowhere else.
      const due = window.setTimeout(() => setQuietTick((tick) => tick + 1), quietBlockedUntil - now);
      return () => window.clearTimeout(due);
    }

    const timer = window.setTimeout(() => {
      void (async () => {
        // Sleep before stopping, not after (plan W7.2). `voice.stop()` tears
        // the room down, which raises the `room_teardown` sleep in the effect
        // below — so a stop that ran first would win the race and record
        // `room_teardown` for a timer that actually fired. Sleeping first makes
        // that second call a no-op (she is already asleep, so it returns
        // without a record) and the cause on screen stays true.
        //
        // A sleep that *fails* must not strand a live session behind a clock
        // that has already fired, so the stop runs regardless.
        try {
          await invoke("sleep_companion", { cause: "timeout" });
        } catch (cause) {
          setVoiceError(cause instanceof Error ? cause.message : "Sayu couldn't return to sleep.");
        }
        await voice.stop();
      })().catch((cause) => {
        setVoiceError(cause instanceof Error ? cause.message : "Sayu couldn't end the voice session.");
      });
    }, idleTimeoutSeconds * 1000);
    return () => window.clearTimeout(timer);
  }, [
    idleTimeoutSeconds,
    quietBlockedUntil,
    quietTick,
    quietState,
    voice.isActive,
    voice.stop,
  ]);

  useEffect(() => {
    let active = true;
    let unlistenLifecycle: (() => void) | undefined;
    let unlistenManual: (() => void) | undefined;
    let unlistenWake: (() => void) | undefined;
    let unlistenWakeError: (() => void) | undefined;

    void listen<{ to: IslandState }>("lifecycle_state", (event) => {
      if (active) {
        setState(event.payload.to);
        if (event.payload.to === "SLEEPING") {
          setManuallyOpen(false);
          // The exchange belongs to the session, and the session is over. See
          // the `heard`/`exchange` declaration: cleared here rather than on
          // `!voice.isActive`, which the async start of the next wake flips.
          setHeard(null);
          setExchange(null);
        }
      }
    }).then((stop) => {
      if (active) unlistenLifecycle = stop;
      else stop();
    }).catch((cause) => {
      setVoiceError(cause instanceof Error ? cause.message : "The island could not observe companion state.");
    });
    void listen("island_manual_opened", () => {
      if (active) setManuallyOpen(true);
    }).then((stop) => {
      if (active) unlistenManual = stop;
      else stop();
    }).catch((cause) => {
      setVoiceError(cause instanceof Error ? cause.message : "The island shortcut could not be observed.");
    });
    void listen<WakeEvent>("wake", (event) => {
      if (!active || voiceActive.current || voiceStarting.current) return;
      voiceStarting.current = true;
      setVoiceError(null);
      // The wake utterance is the first thing this exchange heard, so it seeds
      // the acknowledgement before any transcript message exists. A bare wake
      // carries no text and seeds nothing. The previous reply goes, because
      // what she said last time is not what she is about to say.
      const utterance = event.payload.utteranceText?.trim() || null;
      setHeard(utterance);
      setExchange(null);
      if (Number.isInteger(event.payload.idleTimeoutSeconds) && event.payload.idleTimeoutSeconds >= 0) {
        setIdleTimeoutSeconds(event.payload.idleTimeoutSeconds);
      }
      void voice.start(event.payload.utteranceText?.trim() || undefined)
        .catch((cause) => {
          setVoiceError(cause instanceof Error ? cause.message : "Sayu couldn't start the voice session.");
          // Deliberately no cause: nothing went wrong with an *idle* clock —
          // a wake that never became a session is undone, not explained by
          // `idle_transition`, and the `wake_error` above is the record of it.
          // She still has to go back to sleep, because the wake left her `WAKING`.
          void invoke("sleep_companion").catch((sleepError) => {
            setVoiceError(
              sleepError instanceof Error
                ? sleepError.message
                : "Sayu couldn't return to sleep after the failed wake.",
            );
          });
        })
        .finally(() => {
          voiceStarting.current = false;
        });
    }).then((stop) => {
      if (active) unlistenWake = stop;
      else stop();
    }).catch((cause) => {
      setVoiceError(cause instanceof Error ? cause.message : "The island could not listen for wake requests.");
    });
    void listen<{ message?: string }>("wake_error", (event) => {
      if (active && event.payload.message) setVoiceError(event.payload.message);
    }).then((stop) => {
      if (active) unlistenWakeError = stop;
      else stop();
    }).catch((cause) => {
      setVoiceError(cause instanceof Error ? cause.message : "The wake service reported an error.");
    });

    return () => {
      active = false;
      unlistenLifecycle?.();
      unlistenManual?.();
      unlistenWake?.();
      unlistenWakeError?.();
    };
  }, [voice.start]);

  return (
    <main
      className="island"
      data-state={visibleState}
      data-expanded={expanded}
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >
      <div className="island__surface">
        <div className="island__halo" aria-hidden="true" />
        <div className="island__avatar" aria-hidden="true">
          <span className="island__avatar-core" />
        </div>
        <div className="island__copy">
          <div className="island__eyebrow">
            <span className="island__presence" />
            SAYU
          </div>
          <div className="island__title">{copy.title}</div>
          {heard ? <div className="island__ack">{`“${heard}”`}</div> : null}
          <div className="island__detail">{voiceError ?? exchange ?? copy.detail}</div>
        </div>
        <div className="island__wave" aria-hidden="true">
          {Array.from({ length: 5 }, (_, index) => (
            <span key={index} style={{ "--bar": index } as CSSProperties} />
          ))}
        </div>
        <div className="island__shortcut" aria-hidden="true">
          <kbd>CTRL</kbd>
          <span>+</span>
          <kbd>SHIFT</kbd>
          <span>+</span>
          <kbd>SPACE</kbd>
        </div>
      </div>
    </main>
  );
}
