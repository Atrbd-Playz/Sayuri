import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLumineVoice } from "../features/voice/useLumineVoice";
import { IslandContent } from "./IslandContent";
import {
  activityFromRecord,
  clampLine,
  ISLAND_COPY,
  resolvePhase,
  wantsExpanded,
  type IslandActivity,
  type IslandResult,
  type IslandState,
} from "./islandCues";
import { useIslandFrame } from "./useIslandWindow";

export type { IslandState } from "./islandCues";

type WakeEvent = {
  phrase: string;
  utteranceCaptured: boolean;
  utteranceText?: string;
  durationMs: number;
  idleTimeoutSeconds: number;
};

/**
 * The capsule's two resting sizes.
 *
 * Numbers rather than `auto`, because both are animated and a spring cannot
 * interpolate to "whatever the content needs" — the expanded height is computed
 * from the rows that are actually present, so the frame is always exactly the
 * card's size and no text is ever clipped.
 */
const COMPACT_WIDTH = 340;
const COMPACT_HEIGHT = 58;
const EXPANDED_WIDTH = 460;
const EXPANDED_BASE_HEIGHT = 150;
const QUOTE_HEIGHT = 22;
const ACTIVITY_HEIGHT = 54;

/**
 * How long after the last tool record the worker is still considered busy.
 *
 * The number is the stage ledger's own `LIVE_MS`, which is itself the worker's
 * task budget: a running entry that has said nothing for 90 seconds is not
 * running any more. Restated here with its source named rather than reached for,
 * because this bundle must not import the dashboard's modules.
 */
const TOOL_QUIET_GRACE_MS = 90_000;

/**
 * The longest a single activity may claim the island without a new record.
 *
 * A running tool whose "done" never arrives — a worker killed mid-step, a room
 * torn down between two records — would otherwise leave "Sending a message"
 * on screen indefinitely. The activity's own bracket is normally milliseconds
 * away; this is only the recovery path, and it is deliberately shorter than the
 * worker's 90-second budget because the island is a *display*, not the ledger.
 */
const ACTIVITY_STALE_MS = 45_000;

/** How long a finished result stays before the pill goes back to its state. */
const RESULT_LINGER_MS = 5200;
const FAILURE_LINGER_MS = 8000;

export function Island() {
  const [state, setState] = useState<IslandState>("SLEEPING");
  const [manuallyOpen, setManuallyOpen] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [idleTimeoutSeconds, setIdleTimeoutSeconds] = useState(45);
  /**
   * Until when the quiet clock is suspended, as an epoch millisecond.
   *
   * Plan W7.1 requires the idle timer to be suspended by "a pending approval"
   * and "a running task" as well as by voice state, and voice state alone cannot
   * name either. While the worker waits for an answer it has stopped speaking,
   * so the room is back in `listening` and the clock runs — and the gate allows
   * 60 seconds for that answer against a quiet period that defaults to 45. The
   * session was therefore put to sleep **under a question the user was still
   * deciding**. An "Allow" pressed a moment later landed in a room that no
   * longer existed, which is the "I approved and nothing happened" failure.
   *
   * Always a bounded future timestamp, never a latch. Both writers expire on
   * their own, so nothing here can leave the companion permanently unsleepable.
   */
  const [quietBlockedUntil, setQuietBlockedUntil] = useState(0);
  /** Bumped when `quietBlockedUntil` passes, so the clock effect re-arms once. */
  const [quietTick, setQuietTick] = useState(0);
  const clockSuspendedRef = useRef(false);
  const quietReasonRef = useRef<string | null>(null);
  /**
   * What the user said this exchange, and what Sayu said back.
   *
   * Two strings rather than a message list: the island draws one acknowledgement
   * and one current reply, not a transcript. `heard` is seeded from the wake
   * utterance and follows the room's `user` messages; `exchange` follows
   * `sayuri`. A user message clears `exchange`, because an answer that has not
   * been given yet must not leave the previous one on screen under "Thinking".
   */
  const [heard, setHeard] = useState<string | null>(null);
  const [exchange, setExchange] = useState<string | null>(null);
  /**
   * The tool call in flight, and the few seconds after it ends.
   *
   * `activity` is the live record — a running step, its number, the tool's own
   * label. `result` is what replaces it once the call closes, because "Open the
   * browser — Finished" is a different sentence from "In the browser", and the
   * island is the only surface where a person sees one turn of work end without
   * opening the dashboard.
   *
   * Neither is a lifecycle state. The companion stays `LISTENING` through a
   * tool call, so a model that only knew the lifecycle would say "Go ahead, I'm
   * with you" at the one moment she is busy.
   */
  const [activity, setActivity] = useState<IslandActivity | null>(null);
  const [result, setResult] = useState<IslandResult | null>(null);
  /**
   * The user's own size preference, for this activity only.
   *
   * `null` means "the island decides": expanded for a live activity, a result or
   * a problem, compact otherwise. A click stores a preference, and it is cleared
   * whenever the thing on screen changes — so collapsing a result does not also
   * collapse the account of the next one.
   */
  const [override, setOverride] = useState<"open" | "closed" | null>(null);

  const voice = useLumineVoice({
    onMessage: (message) => {
      const text = clampLine(message.content, 160) ?? "";
      if (message.role === "user") {
        setHeard(text || null);
        setExchange(null);
      } else if (message.role === "sayuri") {
        setExchange(text || null);
      }
    },
    // A streaming update carries the whole message, so `role` arrives with the
    // new text; a changes object without one says nothing about which side of the
    // exchange moved, and is dropped.
    onUpdateMessage: (_id, changes) => {
      if (typeof changes.content !== "string") return;
      const text = clampLine(changes.content, 160) ?? "";
      if (changes.role === "user") {
        setHeard(text || null);
        setExchange(null);
      } else if (changes.role === "sayuri") {
        setExchange(text || null);
      }
    },
    // Both of these exist to answer one question the voice state cannot: is she
    // waiting on something? See `quietBlockedUntil` above.
    onPermission: (request) => {
      // Epoch seconds. `0` means the worker sent no deadline, not "never" — and
      // blocking on a deadline we do not have would be the permanently
      // unsleepable failure this design avoids.
      if (request.expiresAt > 0) {
        quietReasonRef.current = "pending approval";
        setQuietBlockedUntil((current) => Math.max(current, request.expiresAt * 1000));
      }
    },
    // Every record, not only the bracket: a progress step is as much "still
    // working" as the call it belongs to. Each one pushes the horizon out, so a
    // task with a sixty-second silent step is not put to sleep in the middle.
    onToolActivity: (record) => {
      quietReasonRef.current = "tool activity";
      setQuietBlockedUntil((current) => Math.max(current, Date.now() + TOOL_QUIET_GRACE_MS));
      // A new record means the last call's result is no longer what is happening.
      if (record.status === "started") setResult(null);
      setActivity(activityFromRecord(record));
    },
    onError: setVoiceError,
  });
  const voiceActive = useRef(false);
  const voiceStarting = useRef(false);

  const phase = resolvePhase({
    voiceError,
    voiceState: voice.state,
    lifecycle: state,
    activity,
    result,
  });
  const copy = ISLAND_COPY[phase];

  /**
   * Whether she is genuinely idle, which is the only time the quiet clock runs.
   *
   * Plan W7.1 names what suspends it: `THINKING`, `EXECUTING`, `SPEAKING`, a
   * pending approval, a running task, error recovery. The last three are the
   * `quietBlockedUntil` horizon; the first three are this — and the room reports
   * `listening` while the worker is thinking, so a slow thought could otherwise
   * put her to sleep mid-turn, the one moment the timeout must not fire.
   */
  const quietState = phase === "LISTENING" || phase === "IDLE";

  useEffect(() => {
    const previous = voiceActive.current;
    voiceActive.current = voice.isActive;
    // A session that ended without anybody putting her to sleep (plan W7.2):
    // a room that dropped, a failure mid-connect, a stop from the dashboard. A
    // sleep that already happened (the timer fired first) returns without a
    // record, so the cause stays the one that actually occurred. Never allowed
    // to reject: this runs in the teardown path.
    if (previous && !voice.isActive) {
      void invoke("sleep_companion", { cause: "room_teardown" }).catch(() => undefined);
    }
  }, [voice.isActive]);

  /** Report each flip of the quiet clock (plan W7.2, ADR-0008 #6). */
  useEffect(() => {
    const suspended = quietBlockedUntil > Date.now();
    if (suspended === clockSuspendedRef.current) return;
    clockSuspendedRef.current = suspended;
    if (!suspended) quietReasonRef.current = null;
    if (!voice.isActive) {
      // The session ended with the clock held: reset silently, never as
      // `resumed` — a resumed clock would claim a timer is running when there is
      // no session left to time.
      return;
    }
    void invoke("idle_clock", {
      action: suspended ? "suspended" : "resumed",
      reason: suspended ? quietReasonRef.current ?? undefined : undefined,
    }).catch(() => undefined);
  }, [quietBlockedUntil, quietTick, voice.isActive, voice.state]);

  // A finished session owes the next one a clean clock.
  useEffect(() => {
    if (!voice.isActive) setQuietBlockedUntil(0);
  }, [voice.isActive]);

  useEffect(() => {
    // `quietState` rather than `voice.state === "listening"`: the lifecycle is
    // what knows she is thinking or running a tool, and the room reports
    // `listening` through all of it.
    if (!voice.isActive || !quietState || idleTimeoutSeconds === 0) return;

    const now = Date.now();
    if (quietBlockedUntil > now) {
      // Re-armed once at the moment it clears rather than polled.
      const due = window.setTimeout(() => setQuietTick((tick) => tick + 1), quietBlockedUntil - now);
      return () => window.clearTimeout(due);
    }

    const timer = window.setTimeout(() => {
      void (async () => {
        // Sleep before stopping, not after: `voice.stop()` raises the
        // `room_teardown` sleep below, and a stop that ran first would record
        // `room_teardown` for a timer that actually fired.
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
  }, [idleTimeoutSeconds, quietBlockedUntil, quietTick, quietState, voice.isActive, voice.stop]);

  /**
   * The activity's own clock.
   *
   * A running record gets a stale guard and nothing else. A finished one is
   * handed to `result` — after a beat, so the closing record is readable before
   * it is summarised — and then dropped. Both timers are cleared on unmount or
   * on a newer record, which is what keeps a rapid sequence of steps from
   * arming five timers that fire on a screen showing something else.
   */
  useEffect(() => {
    if (!activity) return;

    if (activity.status === "running") {
      const guard = window.setTimeout(() => {
        setActivity((current) => (current?.key === activity.key ? null : current));
      }, ACTIVITY_STALE_MS);
      return () => window.clearTimeout(guard);
    }

    const settle = window.setTimeout(() => {
      setResult({
        ok: activity.status !== "failed",
        label: activity.status === "failed" ? `${activity.label} failed` : activity.label,
        detail: activity.status === "failed" ? activity.detail : "Finished just now",
        at: Date.now(),
      });
      setActivity((current) => (current?.key === activity.key ? null : current));
    }, activity.status === "failed" ? 500 : 1400);
    return () => window.clearTimeout(settle);
  }, [activity]);

  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(
      () => setResult(null),
      result.ok ? RESULT_LINGER_MS : FAILURE_LINGER_MS,
    );
    return () => window.clearTimeout(timer);
  }, [result]);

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
          // The exchange belongs to the session, and the session is over.
          setHeard(null);
          setExchange(null);
          // So does the work it was showing. A result from a finished call
          // outliving the room is a claim about a conversation that ended.
          setActivity(null);
          setResult(null);
          setOverride(null);
        }
      }
    }).then((stop) => {
      if (active) unlistenLifecycle = stop;
      else stop();
    }).catch((cause) => {
      setVoiceError(cause instanceof Error ? cause.message : "The island could not observe companion state.");
    });
    void listen("island_manual_opened", () => {
      if (active) {
        setManuallyOpen(true);
        setOverride(null);
      }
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
      // the acknowledgement before any transcript message exists.
      const utterance = clampLine(event.payload.utteranceText, 160);
      setHeard(utterance);
      setExchange(null);
      setResult(null);
      setActivity(null);
      if (Number.isInteger(event.payload.idleTimeoutSeconds) && event.payload.idleTimeoutSeconds >= 0) {
        setIdleTimeoutSeconds(event.payload.idleTimeoutSeconds);
      }
      void voice.start(event.payload.utteranceText?.trim() || undefined)
        .catch((cause) => {
          setVoiceError(cause instanceof Error ? cause.message : "Sayu couldn't start the voice session.");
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

  /**
   * Auto-expansion, and the user's override of it.
   *
   * The context key is what makes the override *scoped*: a new activity, a new
   * result or a new phase clears it, so a collapse applies to the thing that was
   * on screen rather than to everything afterwards. Without it, collapsing one
   * result would keep every later activity compact — a setting the user never
   * made and could not find.
   */
  const contextKey = `${phase}:${activity?.key ?? ""}:${result?.at ?? ""}`;
  useEffect(() => {
    setOverride(null);
  }, [contextKey]);

  const autoExpanded = wantsExpanded(phase, activity);
  const expanded = manuallyOpen || (override ? override === "open" : autoExpanded);

  const toggleExpanded = () => {
    setManuallyOpen(false);
    setOverride(expanded ? "closed" : "open");
  };

  /**
   * The frame follows the capsule.
   *
   * Both heights are computed rather than measured, so the window is resized
   * from the same numbers the spring is animating to. `useMemo` is not needed —
   * `useIslandFrame` takes primitives — but the height expression is named once
   * so the two users of it cannot disagree.
   */
  const activityVisible = Boolean(activity) || Boolean(result);
  const expandedHeight =
    EXPANDED_BASE_HEIGHT + (heard ? QUOTE_HEIGHT : 0) + (activityVisible ? ACTIVITY_HEIGHT : 0);
  useIslandFrame(expanded, COMPACT_WIDTH, COMPACT_HEIGHT, EXPANDED_WIDTH, expandedHeight);

  const detail = clampLine(
    phase === "ERROR"
      ? voiceError
      : phase === "EXECUTING"
        ? activity?.detail ?? activity?.label ?? copy.detail
        : phase === "RESULT"
          ? result?.detail ?? result?.label ?? copy.detail
          : exchange ?? copy.detail,
  );

  const sessionActive = voice.isActive;
  const reduceMotion = useReducedMotion();

  const openDashboard = () => {
    void invoke("show_dashboard").catch(() => undefined);
  };
  const dismiss = () => {
    setManuallyOpen(false);
    setOverride("closed");
    // Hiding the window is the request; a failure here means there is no window
    // left to hide, which is the state the click asked for anyway.
    void invoke("hide_island").catch(() => undefined);
  };
  const endSession = () => {
    void voice.stop().catch(() => undefined);
  };

  /**
   * The summary a screen reader is told.
   *
   * Built from the same fields the card draws, so the spoken version cannot
   * describe a state the picture does not show. The heard quote is included
   * only while it is on screen — under a compact pill it is not readable, and
   * announcing it would be reading out something the user cannot see.
   */
  const announcement = useMemo(() => {
    const parts = [`Sayu. ${copy.label}.`];
    if (activityVisible && (activity?.label || result?.label)) parts.push(activity?.label ?? result?.label ?? "");
    if (detail) parts.push(detail);
    return parts.filter(Boolean).join(" ");
  }, [copy.label, activityVisible, activity, result, detail]);

  return (
    <main className="island" data-phase={phase} data-expanded={expanded}>
      <motion.div
        className="island__capsule"
        data-phase={phase}
        data-expanded={expanded}
        initial={reduceMotion ? false : { opacity: 0, y: -10, scale: 0.96 }}
        animate={{
          opacity: 1,
          y: 0,
          scale: 1,
          width: expanded ? EXPANDED_WIDTH : COMPACT_WIDTH,
          height: expanded ? expandedHeight : COMPACT_HEIGHT,
          borderRadius: expanded ? 26 : 29,
        }}
        transition={
          reduceMotion
            ? { duration: 0.12 }
            : {
                type: "spring",
                stiffness: 420,
                damping: 38,
                mass: 0.9,
                opacity: { duration: 0.24, ease: [0.22, 1, 0.36, 1] },
              }
        }
        whileHover={reduceMotion ? undefined : { scale: expanded ? 1 : 1.014 }}
        role="status"
        aria-live="polite"
        aria-atomic="true"
        aria-label={announcement}
      >
        <span className="island__ambient" aria-hidden="true" />
        <AnimatePresence initial={false}>
          {expanded ? (
            <motion.div
              key="expanded"
              className="island__panel"
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: reduceMotion ? 0.01 : 0.18, ease: [0.22, 1, 0.36, 1] }}
            >
              <IslandContent
                phase={phase}
                expanded
                heard={heard}
                detail={detail}
                activity={activity}
                result={result}
                speaking={voice.state === "speaking"}
                subscribeAudioLevel={voice.subscribeAudioLevel}
                sessionActive={sessionActive}
                onOpen={openDashboard}
                onDismiss={dismiss}
                onEnd={endSession}
              />
            </motion.div>
          ) : (
            <motion.button
              key="compact"
              type="button"
              className="island__panel island__panel--hit"
              onClick={toggleExpanded}
              aria-expanded={false}
              aria-label={`${copy.label}. Open Sayu's island.`}
              initial={{ opacity: 0, y: -6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 4 }}
              transition={{ duration: reduceMotion ? 0.01 : 0.16, ease: [0.22, 1, 0.36, 1] }}
            >
              <IslandContent
                phase={phase}
                expanded={false}
                heard={heard}
                detail={detail}
                activity={activity}
                result={result}
                speaking={voice.state === "speaking"}
                subscribeAudioLevel={voice.subscribeAudioLevel}
                sessionActive={sessionActive}
                onOpen={openDashboard}
                onDismiss={dismiss}
                onEnd={endSession}
              />
            </motion.button>
          )}
        </AnimatePresence>
        {expanded && (
          <button
            type="button"
            className="island__collapse"
            onClick={toggleExpanded}
            aria-label="Collapse"
            title="Collapse"
          >
            <span aria-hidden="true" />
          </button>
        )}
      </motion.div>
    </main>
  );
}
