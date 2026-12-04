import { LocalVideoTrack, ParticipantKind, Room, RoomEvent, Track, type Participant, type RemoteParticipant, type RemoteTrack, type RemoteTrackPublication, type TranscriptionSegment } from "livekit-client";
import { invoke } from "@tauri-apps/api/core";
import { getLiveKitSession, type LiveKitSession } from "../../lib/livekit";
import { resolveEmotionIntent } from "../emotion/emotion-controller";
import type { LumineEmotionIntent } from "../../components/avatar/avatarTypes";
import { interruptionMetadata, type InterruptionMode } from "./interruption";
import { AudioLevelMonitor } from "./audioLevel";

/**
 * The voice connection's own vocabulary: is there a room, and what is it doing.
 *
 * Two members were retired here, both for the same reason: nothing ever wrote
 * them, so every reader of them was reading a state the manager cannot be in.
 *
 * - `"idle"` was a synonym for `"disconnected"`. `fb46e6c` (2026-09-23)
 *   renamed every *write* of it and left the reads behind, which is how
 *   `isActive` came to answer `true` forever. The name survives as a
 *   **connection** state (below), where `disconnected` actually maps to it.
 * - `"disconnecting"` was a synonym for `"ending"`, and its three guards were
 *   therefore no-ops. `stop()` nulls `activeSession` synchronously *before*
 *   teardown, so `!session` is the check that was always doing the work.
 *
 * `"thinking"` is kept deliberately even though nothing produces it yet. It is
 * a real companion state (ADR-0005) and the surfaces that draw it -- presence,
 * island, transcript header -- are already wired for it. What it must *not* get
 * is a producer inside this class: ADR-0005 #1 says the webview never infers
 * the companion state from room events, and its producer is the runtime's
 * `lifecycle_state` (plan W3.6). Declared here, supplied there.
 */
export type LumineVoiceStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "ending"
  | "error"
  | "initializing"
  | "listening"
  | "thinking"
  | "speaking";

export type VoiceMessage = {
  role: "user" | "sayuri";
  content: string;
  timestamp: Date;
  sessionId?: string;
  type: "voice";
  status: "complete" | "processing";
};

/**
 * Something the user needs to be told about, from the agent's own runtime.
 *
 * Distinct from `VoiceToolEvent` because the reaction differs: a tool finishing
 * is a status line, while a rate limit is a warning the user has to act on. The
 * `kind` is the whole point -- `limit` means a wait, and everything else means
 * something went wrong.
 */
export type VoiceNotice = {
  kind: "limit" | "agent_failure";
  /** Written for a person, not a log. */
  message: string;
  /** Named failure, so the UI can be specific without parsing prose. */
  failureKind: string;
  retryable: boolean;
  retryAfter?: number;
  sessionId: string;
};

export type VoiceToolEvent = {
  id: string;
  name: string;
  status: "started" | "completed" | "failed" | "done";
  /**
   * The step inside a multi-stage call, when this record is one.
   *
   * Present only for the worker's progress steps — "opening WhatsApp", "draft is
   * ready" — which is what turns a six-second tool call from a pause into a
   * sequence somebody can follow. Absent on the `started`/`completed` records
   * that bracket the whole call, so `action === undefined` is exactly what "this
   * is the call, not a step in it" means.
   */
  action?: string;
  /**
   * 1-based position within the call's steps, and how many there are.
   *
   * Carried rather than counted so a UI can say "step 3 of 6" without knowing
   * which steps have already arrived — they arrive interleaved with each other,
   * so a counter would be a guess.
   */
  index?: number;
  total?: number;
  /**
   * The task a `run_task` step belongs to, when this record is one.
   *
   * Present only on the steps of a multi-step task, and it is what groups them:
   * `action` numbers a step *within* its call, and two tasks in a session would
   * otherwise both produce a `step1`. The block's own header, status and
   * duration come from the `run_task` call bracket, which carries no `taskId` —
   * so "this is a task step" is `taskId !== undefined`, exactly as "this is a
   * step rather than the call" is `action !== undefined`.
   */
  taskId?: string;
  /** A short status for the transcript. Never the tool's payload. */
  message: string;
  /**
   * The tool's actual output, for the transient surface that shows it.
   *
   * Separate from `message` on purpose: the transcript accumulates and the
   * stage ledger does not, and the payload is the model's input rather than
   * something said out loud. This is the one surface where showing it costs
   * nothing and helps.
   */
  payload?: string;
  timestamp: Date;
  sessionId: string;
  durationMs?: number;
};

/**
 * A picture of the page Sayu is driving, sent so the user can watch.
 *
 * This is a *preview*, and the distinction is the whole contract. Sayu may not
 * have looked at the frame at all — the model only receives an image when it
 * explicitly asks (`web_control screenshot for_model=true`), because a picture in
 * its context is re-billed on every later turn for the rest of the conversation.
 * So the honest rendering is "what Sayu can see", not "what Sayu sees".
 *
 * `ageMs` exists for the same reason it does on the camera side
 * (`visual_state`): a preview with no timestamp reads as live, and Sayu is
 * holding a photograph.
 */
export type VoiceBrowserPreview = {
  /** A `data:image/jpeg` URL. Never anything else — see `parseBrowserPreview`. */
  image: string;
  url: string;
  title: string;
  bytes: number;
  capturedAt: number;
  /** How stale the picture is, measured on arrival. `undefined` if unknowable. */
  ageMs?: number;
  reason: string;
  sessionId: string;
};

/**
 * One look at the user's screen, published by `desktop_control`.
 *
 * **Metadata, not a picture.** The desktop tool reads the Windows
 * accessibility tree rather than capturing pixels, so this names the window and
 * counts its clickable controls instead of shipping a JPEG. That is the honest
 * shape of the data, not an omission — and it means the panel can list what
 * Sayu is about to be able to click, which a screenshot could not.
 *
 * `generation` is the worker's own token, carried through unchanged so the
 * panel can show the same number the model is reasoning about. A user watching
 * "she is looking at screen #4" and the model clicking ref 7 from screen #3 is
 * exactly the confusion this makes visible.
 */
export type VoiceScreenState = {
  generation: number;
  window: string;
  process: string;
  /** Whether the window exposes anything clickable by name at all. */
  addressable: boolean;
  /**
   * Whether coordinates this process reads and coordinates it clicks agree.
   * False on a system too old for per-monitor DPI awareness, where every click
   * lands at the scale factor's distance from where it was aimed.
   */
  dpiAligned: boolean;
  /** How many controls the observation listed. */
  elements: number;
  capturedAt: number;
  /** How old the observation is, measured on arrival. `undefined` if unknowable. */
  ageMs?: number;
  sessionId: string;
};

/**
 * One approval the worker is waiting on before it may act.
 *
 * The UI half of the permission gate: the tool on the Python side is blocked
 * until this request is answered or expires, so an unanswered card is not a
 * prompt the model will work around -- it is a refusal with a clock on it.
 *
 * The answer travels back on the same topic as a `permission_response`, and it
 * must carry `id`: a single-use token the worker minted and is holding in *this*
 * session's pending set. Nothing here can approve a request from an earlier
 * call, because the id simply will not exist by then.
 */
export type VoicePermissionRequest = {
  /** Single-use token minted by the worker. Answering it twice does nothing. */
  id: string;
  tool: string;
  /** The verb being asked about: "launch", "close", "send", ... */
  action: string;
  /**
   * The class the worker declared in its own code, never a word from the model.
   *
   * An absent or unrecognised class is read as `sensitive` rather than as
   * something milder: this display must not be the one place the ladder can be
   * climbed down.
   */
  actionClass: "read" | "act" | "sensitive" | "destructive";
  /** One line for a person, saying in full what will happen. */
  summary: string;
  /**
   * The exact question Sayu is speaking right now.
   *
   * Rendered rather than re-derived. The card and the spoken question come from
   * one function on the worker, and a UI that phrased the action in its own words
   * would be a second place where "what am I approving" is decided -- the one the
   * user reads while deciding.
   */
  question: string;
  /** What it acts on: an app name, a window title, a phone number. */
  target: string;
  /** Epoch seconds from the worker's clock; the same machine, so it agrees. */
  expiresAt: number;
  sessionId: string;
};

export type VoiceManagerSnapshot = {
  state: LumineVoiceStatus;
  muted: boolean;
  error: string | null;
  startedAt: number | null;
  isActive: boolean;
  sessionId: string | null;
  roomName: string | null;
};

/**
 * The part of `get_setup_status` this file acts on.
 *
 * Only what the gate reads: whether the active profile can be built on this
 * machine, why the configuration is blocking, and which variables are still
 * empty. The full answer also carries the wizard's slot labels and setup links,
 * which belong to the Settings screen rather than to the call path.
 */
type SetupSnapshot = {
  ready: boolean;
  blocking: string[];
  required: {
    id: string;
    label: string;
    local: boolean;
    /** The variables of this provider with no value anywhere. Empty when satisfied. */
    missing?: string[];
  }[];
};

type SessionContext = {
  id: string;
  generation: number;
  roomName: string;
  identity: string;
  room: Room;
  remoteAudioElements: Set<HTMLAudioElement>;
  audioElementsByTrack: Map<string, HTMLAudioElement>;
  attachedTrackSids: Set<string>;
  transcriptMessageIds: Set<string>;
  agentTimer?: number;
  agentConnected: boolean;
  muted: boolean;
  /**
   * The video track this session published, and which source it came from.
   *
   * Held rather than re-derived because LiveKit uses only the most recently
   * published video track: unpublishing the wrong one leaves the previous
   * source live in the room, and the self-view card would then be showing a
   * track the model cannot see. One published track, tracked by name.
   */
  publishedVideo?: LocalVideoTrack;
  publishedVideoSource?: "camera" | "screen";
  /**
   * Sayu's loudness, for the presence layer.
   *
   * Manager-scoped, not per session. See `subscribeAudioLevel` for why, and
   * `AudioLevelMonitor.attach` for how one context is re-pointed across calls
   * rather than accumulated.
   */
  disposed: boolean;
};

const AGENT_IDENTITY = "Lumine";

/**
 * The room topic a typed message must be sent on to become a turn.
 *
 * `livekit-client` does not export this, so it is declared here rather than
 * imported, and it is the one string in this module that can rot silently. It
 * mirrors `livekit.agents.types.TOPIC_CHAT`, which `RoomIO.__init__` registers
 * unconditionally:
 *
 *     self._room.register_text_stream_handler(TOPIC_CHAT, self._on_chat_text_stream)
 *
 * so a message on this topic arrives as a `TextInputEvent` and the model answers
 * it out loud, through the same pipeline, persona and tools as a spoken turn.
 * Sending on any other topic is not an error anywhere — it simply never reaches
 * her, which reads as a broken app rather than as a wrong string.
 *
 * To re-verify after a `livekit-agents` upgrade:
 *   grep -n "TOPIC_CHAT" .venv/Lib/site-packages/livekit/agents/types.py
 * A mismatch here is a one-line fix. A mismatch found by a user typing into a
 * composer is a bug report.
 */
const TOPIC_CHAT = "lk.chat";
/**
 * The topic approval cards arrive on and answers leave on.
 *
 * Named rather than inlined for the same reason `TOPIC_CHAT` is: sent on the
 * wrong topic, a permission card vanishes on one side with no error on the
 * other, and the user sees a tool that silently waits until it refuses.
 */
const TOPIC_PERMISSION = "sayuri.permission";

/**
 * The user's own words, as STT recognises them.
 *
 * The one channel the room did not already carry. `handleTranscription` listens
 * to `TranscriptionReceived`, which LiveKit raises for what the *agent* says;
 * the agent consumes the user's STT privately and published nothing, so a person
 * talking into the app saw an empty transcript while she answered them. The
 * worker now publishes the recognised text here (`agent.py`'s
 * `on_user_input_transcribed`), on its own topic because it is a different
 * speaker, a different lifetime and -- unlike a tool status -- something the
 * transcript accumulates.
 */
const TOPIC_TRANSCRIPT = "sayuri.transcript";

/**
 * Where `agent/tools/browser/preview.py` publishes a page screenshot.
 *
 * Its own topic rather than a field on `sayuri.tool`, because that topic is
 * transient status text and a picture is not: routing a few hundred KB of base64
 * through it would put a screenshot in the same queue as "opening WhatsApp" and
 * let one slow publish reorder the other. Mirrors `preview.TOPIC` on the worker
 * side.
 */
const TOPIC_BROWSER = "sayuri.browser";

/**
 * What Sayu can see of the user's screen, when `desktop_control` observes it.
 *
 * Its own topic for the same reason the browser preview has one: this is a
 * *state* the user is entitled to watch, not transient status text. A person
 * who has given an agent control of their mouse has a right to know which
 * window it is looking at, and a toast that vanishes in four seconds is not
 * that.
 *
 * There is no picture here, and that is the honest shape of the data rather
 * than a missing one: the desktop tool reads the accessibility tree, so it has
 * names and roles rather than pixels. It is therefore small, and the panel it
 * feeds lists the controls it can click — which is more useful to a user than a
 * low-resolution screenshot would be, and costs nothing to re-send.
 */
const TOPIC_SCREEN = "sayuri.screen";

/**
 * What the app reports about the operating system's answer to a capture.
 *
 * The worker cannot see any of this for itself: the capture happens in a
 * browser window on the other side of a process boundary, so `denied` is not
 * observable in Python and has to be told. Without it, a refused permission and
 * a share that simply is not running arrive as the same empty frame stream, and
 * only one of those has a fix the user can perform — so the model would say
 * "you are not sharing anything" to somebody whose camera it is not allowed to
 * open.
 *
 * One word plus an optional message: `enabled`, `denied`, `error`. The worker's
 * `visual.note_report` decides what it accepts and ignores the rest, so a state
 * neither side has thought of yet is a no-op rather than a lockstep release.
 *
 * Mirrors `visual_state.PERMISSIONS` and the handler `agent.py` registers on
 * this topic. A mismatch is silent in both directions, which is why the string
 * is named here rather than inlined.
 */
const TOPIC_VISION = "sayuri.vision";

/**
 * Minting the room token, which is one Python helper (`livekit_token.py`).
 *
 * Measured at ~2.4 s warm, so 10 s is a four-fold margin over the normal case
 * and still short enough that a dead helper becomes an error in one breath
 * rather than a spinner for a minute and a half.
 */
const TOKEN_TIMEOUT_MS = 10_000;
/**
 * How long a token minted ahead of time is trusted for the next call.
 *
 * The helper mints with a ten-minute TTL, so five minutes leaves half of it as
 * margin — a prewarmed token is taken, used, or dropped well before LiveKit
 * would refuse it. Past this age `start()` mints its own, in parallel with the
 * gate and the worker rather than after them, so a stale prewarm costs one
 * idle spawn at the wrong moment, never a stall on the wake path.
 */
const TOKEN_PREWARM_MAX_AGE_MS = 5 * 60_000;
/**
 * The setup gate, which is the only step of a connect that used to have no bound.
 *
 * `preflight()` awaited a Tauri command that shells out to Python, with nothing on
 * the other side of it: a helper that stalled left the call button spinning and
 * the session `connecting` for as long as the app stayed open, because there was
 * no deadline to expire and no error to show. A gate that cannot answer is a
 * refusal with a sentence, not a spinner.
 */
const PREFLIGHT_TIMEOUT_MS = 30_000;
/**
 * Opening the microphone, which is the other unbounded step.
 *
 * `setMicrophoneEnabled` waits on a capture the webview does not own: a permission
 * prompt somebody walked away from, or a device another process is holding, never
 * settles at all. Bounded so an unanswered prompt becomes "couldn't turn on the
 * microphone" rather than a call that is stuck at `initializing`.
 */
const MICROPHONE_TIMEOUT_MS = 20_000;
const CONNECT_TIMEOUT_MS = 15_000;
const DISPATCH_TIMEOUT_MS = 10_000;
const AGENT_TIMEOUT_MS = 15_000;
/**
 * Past this, a held operation lock is treated as stuck rather than in-flight.
 *
 * Comfortably longer than the longest thing a connect waits for: a 20s worker
 * spawn, a 30s readiness wait, and a 15s agent-join timeout, in sequence.
 */
const OPERATION_LOCK_TIMEOUT_MS = 90_000;
/** Spawning Python and importing the LiveKit SDK is the slow part of a cold start. */
const WORKER_START_TIMEOUT_MS = 20_000;
/** Longer than the spawn: readiness is the worker reporting it registered. */
const WORKER_READY_TIMEOUT_MS = 30_000;
const EMOTION_DEBUG = import.meta.env.VITE_LUMINE_DEBUG_EMOTION === "true";

type ToolStatusPayload = {
  type?: string;
  id?: string;
  name?: string;
  tool?: string;
  status?: string;
  /**
   * The step within a multi-stage call. Its presence is what distinguishes a
   * progress step from the record bracketing the whole call — the two share the
   * `started` and `failed` statuses, so the status cannot do it.
   */
  action?: string;
  index?: number;
  total?: number;
  /** The task a `run_task` step belongs to. Named `task` on the wire. */
  task?: string;
  message?: string;
  summary?: string;
  /** The payload, kept separate from `summary` so the transcript never shows it. */
  result?: string;
  duration_ms?: number;
  timestamp?: number;
};

type NoticePayload = {
  type?: string;
  kind?: string;
  message?: string;
  failureKind?: string;
  retryable?: boolean;
  retryAfter?: number;
};

const NOTICE_KINDS = new Set(["limit", "agent_failure"]);

type PermissionRequestPayload = {
  type?: string;
  id?: string;
  tool?: string;
  action?: string;
  action_class?: string;
  summary?: string;
  question?: string;
  target?: string;
  expires_at?: number;
};

type UserTranscriptPayload = {
  type?: string;
  id?: string;
  text?: string;
  final?: boolean;
  timestamp?: number;
};

/**
 * `user_transcript` -- one revision of what the user is saying.
 *
 * Partials and finals share an `id`, so the transcript updates one row while
 * someone talks instead of appending a sentence per interim guess. Both `id`
 * and non-empty `text` are required: an utterance with no id cannot be updated
 * in place, and an empty one is STT deciding it heard nothing.
 */
function parseUserTranscript(payload: unknown): { id: string; text: string; final: boolean } | null {
  if (!payload || typeof payload !== "object") return null;
  const event = payload as UserTranscriptPayload;
  if (event.type !== "user_transcript") return null;
  const id = (event.id ?? "").trim();
  const text = (event.text ?? "").trim();
  if (!id || !text) return null;
  return { id, text, final: event.final === true };
}

type BrowserPreviewPayload = {
  type?: string;
  reason?: string;
  url?: string;
  title?: string;
  image?: string;
  bytes?: number;
  captured_at?: number;
  /** Stamped by the app on arrival, for the age calculation. */
  received_at?: number;
};

const PERMISSION_ACTION_CLASSES = new Set(["read", "act", "sensitive", "destructive"]);

type ScreenStatePayload = {
  type?: string;
  generation?: number;
  window?: string;
  process?: string;
  addressable?: boolean;
  dpiAligned?: boolean;
  elements?: number;
  captured_at?: number;
  received_at?: number;
};

/**
 * `screen_preview` — what `desktop_control` can see of the screen right now.
 *
 * Every field is validated rather than cast, because this is the one surface
 * where a wrong value would be *believed*: the generation is what the model
 * clicks against, and a panel showing a generation the worker never minted
 * invites a user to approve an action against a screen that has moved.
 *
 * `generation` must be a positive integer. Zero and negatives are refused
 * rather than displayed — the worker counts up from one, so neither can be
 * real, and rendering them would mean inventing a screen state.
 */
function parseScreenState(payload: unknown, sessionId: string): VoiceScreenState | null {
  if (!payload || typeof payload !== "object") return null;
  const event = payload as ScreenStatePayload;
  if (event.type !== "screen_preview") return null;
  const generation = event.generation;
  if (typeof generation !== "number" || !Number.isInteger(generation) || generation < 1) {
    return null;
  }
  const capturedAt = typeof event.captured_at === "number" ? event.captured_at : 0;
  const receivedAt = typeof event.received_at === "number" ? event.received_at : Date.now();
  return {
    generation,
    window: typeof event.window === "string" ? event.window : "",
    process: typeof event.process === "string" ? event.process : "",
    addressable: event.addressable !== false,
    dpiAligned: event.dpiAligned !== false,
    elements: typeof event.elements === "number" && event.elements >= 0 ? event.elements : 0,
    capturedAt,
    ageMs: capturedAt > 0 ? Math.max(0, receivedAt - capturedAt * 1000) : undefined,
    sessionId,
  };
}

/**
 * `browser_preview` — a screenshot of the page Sayu is driving.
 *
 * Separate from `sayuri.tool` because it is a different surface: that topic is
 * transient status text the app renders as a toast, and this is a picture. It
 * arrives on its own topic so a dropped preview can never delay or reorder a
 * tool status.
 *
 * `age_ms` is carried rather than recomputed here. The picture is a photograph,
 * not a live view, and a preview shown without its age reads as though Sayu is
 * still looking at that exact frame — which is the same trap `visual_state` exists
 * to avoid on the camera side.
 *
 * The image is dropped unless it is a `data:image/jpeg` URL: an agent is not a
 * trusted source of markup, and `src` on anything else would be a way to fetch an
 * arbitrary address from the app.
 */
function parseBrowserPreview(payload: unknown, sessionId: string): VoiceBrowserPreview | null {
  if (!payload || typeof payload !== "object") return null;
  const event = payload as BrowserPreviewPayload;
  if (event.type !== "browser_preview") return null;
  const image = (event.image ?? "").trim();
  if (!image.startsWith("data:image/jpeg;base64,")) return null;
  const capturedAt = typeof event.captured_at === "number" ? event.captured_at : 0;
  // Read once into a number, because two separate optional accesses are two
  // separate narrowing checks and the second one is not narrowed by the first.
  const receivedAt = typeof event.received_at === "number" ? event.received_at : 0;
  return {
    image,
    url: (event.url ?? "").trim(),
    title: (event.title ?? "").trim(),
    bytes: typeof event.bytes === "number" ? event.bytes : 0,
    capturedAt,
    // Measured on arrival rather than trusted: the worker stamps `captured_at`
    // from its own clock and the app compares against its own, so the gap is a
    // real transit time rather than a difference between two machines' opinions
    // about what time it is. Undefined when either side is missing, and the UI
    // says nothing about age rather than claiming zero.
    ageMs: capturedAt > 0 && receivedAt > 0 ? Math.max(0, receivedAt - capturedAt) : undefined,
    reason: (event.reason ?? "captured").trim() || "captured",
    sessionId,
  };
}

function parseNotice(payload: unknown, sessionId: string): VoiceNotice | null {
  if (!payload || typeof payload !== "object") return null;
  const event = payload as NoticePayload;
  // `type` and `kind` are both accepted because the record is emitted once and
  // forwarded; being strict about which name is "correct" would only make a
  // notice silently vanish on a rename.
  const kind = (event.kind ?? event.type ?? "").trim();
  if (!NOTICE_KINDS.has(kind)) return null;
  const message = (event.message ?? "").trim();
  if (!message) return null;
  return {
    kind: kind as VoiceNotice["kind"],
    message,
    failureKind: (event.failureKind ?? "").trim() || "unknown",
    retryable: event.retryable !== false,
    retryAfter: typeof event.retryAfter === "number" ? event.retryAfter : undefined,
    sessionId,
  };
}

/**
 * `tool_status` — a tool call started, completed or failed, *or* a step inside
 * one.
 *
 * The step records are what make a multi-stage tool legible. A staged WhatsApp
 * send is six things happening over several seconds; without them the user sees
 * "running send whatsapp" and then nothing, which for a request they are waiting
 * on reads as a hang rather than as work.
 *
 * A step is told apart from a whole call by its `action`, not by its status:
 * `started` and `failed` mean both, and keying off the status would make every
 * call look like a step. Steps arrive twice — `started` when the work begins and
 * `done` with a duration when it finishes — so the UI shows a slow step while it
 * is running and ticks it off when it is not. They share an `id` of
 * `tool.action` so they group, and carry `index`/`total` so the position is
 * readable without the UI counting.
 */
function parseToolStatus(payload: unknown, sessionId: string): VoiceToolEvent | null {
  if (!payload || typeof payload !== "object") return null;
  const event = payload as ToolStatusPayload;
  if (event.type !== "tool_status") return null;
  const name = (event.name || event.tool || "tool").trim();
  const status = event.status;
  const action = (event.action || "").trim();
  const isStep = action.length > 0 && (status === "started" || status === "done" || status === "failed");
  const isCall = status === "started" || status === "completed" || status === "failed";
  if (!name || !event.id || (!isStep && !isCall)) {
    return null;
  }
  return {
    id: event.id,
    name,
    status,
    action: action || undefined,
    // `summary` first, and never `result`. A transcript records what was *said*,
    // and a tool payload is not something anyone said -- it is the model's input,
    // compressed and (for web data) wrapped in an injection guard. Showing it
    // inline would read as though the model had been handed it by the user.
    message: (event.summary || event.message || "").trim(),
    payload: typeof event.result === "string" && event.result.trim() ? event.result : undefined,
    timestamp: typeof event.timestamp === "number" ? new Date(event.timestamp * 1000) : new Date(),
    sessionId,
    durationMs: typeof event.duration_ms === "number" ? event.duration_ms : undefined,
    index: typeof event.index === "number" ? event.index : undefined,
    total: typeof event.total === "number" ? event.total : undefined,
    // `task` is what the worker calls it; `taskId` is what this side calls it,
    // because a field named `task` next to a `task` object in the store would be
    // one name for two things.
    taskId: typeof event.task === "string" && event.task.trim() ? event.task.trim() : undefined,
  };
}

/**
 * One `permission_request` card from the worker, or null.
 *
 * Strict about the shape for the usual reason: a card whose `id` or `summary`
 * did not survive the wire must not be shown as something that can be answered
 * -- answering it would send an id the worker cannot use, and the user would
 * have watched an approval go nowhere. Anything unparseable is dropped here and
 * the worker's own deadline turns it into a refusal.
 */
function parsePermission(payload: unknown, sessionId: string): VoicePermissionRequest | null {
  if (!payload || typeof payload !== "object") return null;
  const event = payload as PermissionRequestPayload;
  if (event.type !== "permission_request") return null;
  const id = (event.id ?? "").trim();
  const summary = (event.summary ?? "").trim();
  if (!id || !summary) return null;
  const actionClass = (event.action_class ?? "").trim();
  return {
    id,
    tool: (event.tool ?? "").trim() || "tool",
    action: (event.action ?? "").trim(),
    // Unknown reads as sensitive, not as something milder.
    actionClass: PERMISSION_ACTION_CLASSES.has(actionClass)
      ? (actionClass as VoicePermissionRequest["actionClass"])
      : "sensitive",
    summary,
    // Falls back to the summary when an older worker does not send it, so the
    // card still renders. The fallback is *not* a re-phrasing: it is the same
    // words, which is why it is safe to show.
    question: (event.question ?? "").trim() || summary,
    target: (event.target ?? "").trim(),
    expiresAt: typeof event.expires_at === "number" ? event.expires_at : 0,
    sessionId,
  };
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string) {
  let timer: number | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) window.clearTimeout(timer);
  }
}

function isAgent(participant: Participant) {
  return (
    participant.kind === ParticipantKind.AGENT ||
    participant.identity.toLowerCase() === AGENT_IDENTITY.toLowerCase() ||
    participant.name?.toLowerCase() === AGENT_IDENTITY.toLowerCase() ||
    participant.metadata?.includes('"role":"agent"') === true
  );
}

function createRoomName() {
  return `sayuri-${crypto.randomUUID().replace(/-/g, "")}`;
}

async function disconnectRoom(room: Room) {
  if (room.state === "disconnected") return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      room.off(RoomEvent.Disconnected, finish);
      resolve();
    };
    room.on(RoomEvent.Disconnected, finish);
    room.disconnect();
    if (room.state === "disconnected") finish();
  });
}

export type VoiceLifecycleCallbacks = {
  onMessage: (message: Record<string, unknown> & { id?: string }) => void;
  onUpdateMessage: (id: string, changes: Partial<Record<string, unknown>>) => void;
  onEmotion: (emotion: LumineEmotionIntent) => void;
  onToolEvent: (event: VoiceToolEvent) => void;
  onNotice: (notice: VoiceNotice) => void;
  /** An approval the worker is waiting on. The UI answers with `sendPermission`. */
  onPermission: (request: VoicePermissionRequest) => void;
  /**
   * A screenshot of the page the browser tools are driving.
   *
   * A picture rather than a status line, so it is a separate callback from
   * `onToolEvent`: it must not become a toast, and it must not end up in the
   * transcript, which accumulates and would then hold a base64 JPEG forever.
   */
  onBrowserPreview?: (preview: VoiceBrowserPreview) => void;
  /**
   * The window `desktop_control` is looking at, when it observes one.
   *
   * Optional because a session that never touches the desktop never publishes
   * one, and a required callback would mean every caller having to implement a
   * screen it will never see.
   */
  onScreenState?: (state: VoiceScreenState) => void;
  onError: (message: string) => void;
};

export class LumineVoiceManager {
  private state: LumineVoiceStatus = "disconnected";
  private muted = false;
  private error: string | null = null;
  private startedAt: number | null = null;
  private activeSession: SessionContext | null = null;
  private generation = 0;
  private operationLock = false;
  /** When the lock was taken, so a lock that outlives its connect can be spotted. */
  private lockHeldAt: number | null = null;
  /**
   * The next session's room, identity and token, minted while the app is at rest.
   *
   * `get_livekit_token` spawns a Python interpreter on every call, and on the
   * wake path that spawn sat between the setup gate and the first connect.
   * Nothing about a mint is time-of-wake-dependent — any fresh token opens any
   * room it names — so it happens while nothing needs it (at mount, and again
   * after every session ends) and `start()` takes the trio whole or not at all:
   * the token only works for the room and identity it was minted with.
   */
  private prewarmedSession: {
    roomName: string;
    identity: string;
    access: LiveKitSession;
    mintedAt: number;
  } | null = null;
  /** The in-flight prewarm, so a mount and a cleanup cannot mint twice. */
  private prewarmInFlight: Promise<void> | null = null;
  private readonly onStateChange: (snapshot: VoiceManagerSnapshot) => void;
  private readonly callbacks: VoiceLifecycleCallbacks;
  /**
   * One audio analyser for the manager's whole life, re-pointed per call.
   *
   * Deliberately not per session: see `subscribeAudioLevel`. A field rather than a
   * lazy getter because the cost of constructing it is a `Set` and the cost of
   * constructing an `AudioContext` per call is a leak nobody sees until the
   * browser starts refusing to make more.
   */
  private readonly audioLevel = new AudioLevelMonitor();

  constructor(callbacks: VoiceLifecycleCallbacks, onStateChange: (snapshot: VoiceManagerSnapshot) => void) {
    this.callbacks = callbacks;
    this.onStateChange = onStateChange;
  }

  getSnapshot(): VoiceManagerSnapshot {
    return {
      state: this.state,
      muted: this.muted,
      error: this.error,
      startedAt: this.startedAt,
      // A session, not a status.
      //
      // This read `state !== "idle" && state !== "error"`, and `"idle"` is a
      // status this class never assigns -- every path out of a call writes
      // `"disconnected"`. So the answer was "true" from construction and stayed
      // true after every call ended, while `sessionId` beside it read `null`:
      // a snapshot that claimed a live room and named no room. That is how the
      // island came to drop every `wake` event (it guards on this flag), the
      // call bar to read "End the call" over a screen with no call, and
      // `useLocalMedia({ enabled })` to never release the camera.
      //
      // `activeSession` is the same source `sessionId` and `roomName` already
      // draw from, so the three can no longer disagree.
      isActive: this.activeSession !== null,
      sessionId: this.activeSession?.id ?? null,
      roomName: this.activeSession?.roomName ?? null,
    };
  }

  /**
   * Subscribe to Sayu's loudness. Returns an unsubscribe.
   *
   * Manager-scoped rather than session-scoped, and that is the whole reason the
   * monitor lives on the manager. A per-session monitor means a subscription
   * taken by a component that outlives a call is handed a monitor that
   * `close()`d at the end of it — the avatar would go permanently still for the
   * rest of the app's life, with no error anywhere to explain it.
   *
   * One monitor also means one `AudioContext` for the whole process rather than
   * one per call. `attach` releases and rebuilds the graph, so a reconnection
   * re-points it, and nothing accumulates.
   */
  subscribeAudioLevel(onLevel: (level: number) => void): () => void {
    return this.audioLevel.subscribe(onLevel);
  }

  private publish() {
    this.onStateChange(this.getSnapshot());
  }

  private setState(nextState: LumineVoiceStatus, nextError?: string | null) {
    this.state = nextState;
    this.error = nextError ?? this.error;
    this.syncWakeSuppression();
    this.publish();
  }

  /**
   * Mute the wake detector for as long as a room exists — and say why.
   *
   * The rule used to be `speaking || thinking`, and that was too narrow in the
   * one direction that matters: during `listening` a wake still reached
   * `Island.tsx`, which called `start()` and opened a **second** LiveKit
   * session — two rooms, two captures of one microphone, and the first room's
   * callbacks still live. Suppression therefore follows the session, not the
   * turn.
   *
   * This is ADR-0009's own trade extended rather than a new one: the decision
   * already accepts "not heard while answering" for synthesis, and a listener
   * that stays live for the rest of the turn would break it for no benefit.
   * Barge-in (Phase 4) is what makes it interruptible; weakening suppression
   * here is explicitly not.
   *
   * `reason` travels with the flag because ADR-0009 #4 requires the
   * `suppression` record to carry it — a wake that did not happen has to be
   * explainable from the log rather than read as a dead microphone.
   */
  private syncWakeSuppression() {
    const suppressed = this.activeSession !== null;
    void invoke("set_wake_suppression", {
      suppressed,
      reason: suppressed ? "voice session active" : "session_ended",
    }).catch(() => {});
  }

  /** Resume the detector with a reason, for the paths that clear the session
   *  directly rather than through `setState`. */
  private resumeWakeDetection(reason: string) {
    void invoke("set_wake_suppression", { suppressed: false, reason }).catch((cause) => {
      console.warn("[Voice] Could not resume wake detection after session cleanup", cause);
    });
  }

  private isCurrentSession(session: SessionContext) {
    return this.activeSession === session && !session.disposed && session.generation === this.generation;
  }

  private async cleanupSession(session: SessionContext, reason?: string) {
    if (session.disposed) return;
      console.info("[Voice] Ending session", {
      sessionId: session.id,
      room: session.roomName,
      reason: reason ?? "cleanup",
    });



    if (session.agentTimer !== undefined) {
      window.clearTimeout(session.agentTimer);
    }

    // Detached, not closed, and before the room teardown so the graph is released
    // while the track that fed it is still resolvable.
    //
    // `detach` and not `close` because the monitor is manager-scoped and its
    // subscribers outlive this call. Closing here would drop the avatar's
    // subscription along with the context, and the next call would leave a face
    // that is permanently still — with nothing in the log to say why.
    // Audio level monitor detached
      console.info("[Voice][Latency]", {
      sessionId: session.id,
      stage: "audio_level_detached",
      elapsedMs: 0,
    });
    this.audioLevel.detach();

    try {
      // Room listeners removed
      console.info("[Voice][Latency]", {
      sessionId: session.id,
      stage: "room_listeners_removed",
      elapsedMs: 0,
    });
      session.room.removeAllListeners();
      // Microphone disabled
      console.info("[Voice][Latency]", {
      sessionId: session.id,
      stage: "microphone_disabled",
      elapsedMs: 0,
    });
    await session.room.localParticipant.setMicrophoneEnabled(false).catch(() => undefined);
      // Before the publications sweep below, and against *this* session: the
      // sweep only stops audio, so a published video track would otherwise
      // survive teardown with its camera still lit.
      await this.unpublishFrom(session).catch(() => undefined);
      session.room.localParticipant.trackPublications.forEach((publication) => {
        if (publication.kind === Track.Kind.Audio) {
          publication.track?.stop();
        }
      });

      session.remoteAudioElements.forEach((element) => {
        element.pause();
        element.srcObject = null;
        element.remove();
      });
      session.remoteAudioElements.clear();
      session.audioElementsByTrack.clear();
      session.attachedTrackSids.clear();
      // Room disconnect
      console.info("[Voice][Latency]", {
        sessionId: session.id,
        stage: "room_disconnected",
        elapsedMs: 0,
      });
      disconnectRoom(session.room);
    } catch (error) {
      console.warn("[Voice] Cleanup warning", error);
    }

    // `session_ended` rather than an implicit `false`: the detector is resumed
    // here while `activeSession` may still point at this session (it is cleared
    // below), so deriving the flag from the session at this instant would read
    // "still active" and leave wake muted for good.
    this.resumeWakeDetection("session_ended");

    try {
      // Room deletion
      console.info("[Voice][Latency]", {
        sessionId: session.id,
        stage: "room_deletion",
        elapsedMs: 0,
      });
      await invoke("delete_livekit_room", { room: session.roomName }).catch((cause) => {
        console.warn("[Voice] Room deletion skipped", cause);
      });
    } catch (error) {
      console.warn("[Voice] Room removal failed", error);
    }

    const shouldResetUi = this.activeSession === session;
    if (shouldResetUi) {
      this.activeSession = null;
      this.startedAt = null;
    }

    if (shouldResetUi || this.generation === session.generation) {
      this.state = "disconnected";
      this.muted = false;
      this.error = null;
      this.publish();
    }
      console.info("[Voice] Cleanup complete", { sessionId: session.id, room: session.roomName });

    // The next wake should not pay for a token mint either, so the replacement
    // is ordered here rather than left to the next mount: a conversation that
    // ends is exactly when the following wake becomes thinkable, and the
    // prewarm's own fresh/in-flight guards make a second call free.
    void this.prewarmSession();
  }

  /**
   * Make sure a Python worker is running before a room is dispatched.
   *
   * Readiness is a separate step from starting: the process has to finish
   * importing the LiveKit SDK and register with the server before a dispatch
   * finds it, and dispatching into a room nobody is listening for produces a room
   * that sits silently connected. So the wait is explicit, and bounded, rather
   * than hoping the spawn has settled by the time the room exists.
   *
   * Failure is not fatal. A worker already started outside Tauri is invisible to
   * Rust and can serve the room fine, so a timeout is reported and then tolerated
   * -- the agent-join timeout further down is the real backstop, and its error
   * message is the one the user will actually need.
   */
  /**
   * Whether the operation lock has outlived any plausible connect.
   *
   * The lock is normally released in a `finally`, so this should never be true.
   * It exists because "the mic button does nothing and only a restart fixes it"
   * is indistinguishable from a hung await, and a stuck lock is cheap to detect
   * and cheap to clear. Generous on purpose: exceeding it means something is
   * genuinely wrong, not that a slow connect was interrupted.
   */
  private lockIsStuck(): boolean {
    return this.lockHeldAt !== null && performance.now() - this.lockHeldAt > OPERATION_LOCK_TIMEOUT_MS;
  }

  /**
   * Refuse to start a session the active profile cannot survive.
   *
   * ## Why this runs before the room exists
   *
   * A missing provider key used to be invisible. The room was created, the token
   * was minted, the microphone was published, and only then did the worker fail
   * to build the profile -- so the user sat in a call that looked live, spoke,
   * and heard nothing, with nothing anywhere naming the missing key. A packaged
   * install is exactly where that happens: `agent/.env` is deliberately not
   * shipped, so the profile's key has to come from the OS keyring, and an empty
   * slot there is a silent mute button.
   *
   * It now runs in parallel with the worker and the mint rather than first, and
   * is awaited before `room.connect` -- the first thing any of the three
   * touches. Nothing before the connect is user-visible, so the gate's refusal
   * still happens before a room exists while no longer sitting in front of two
   * interpreter launches on every wake.
   *
   * `get_setup_status` is the same reduction the Settings screen renders, so the
   * call path cannot disagree with what the Providers page shows.
   *
   * ## Presence, not validity
   *
   * A present key is not a working one, and proving it is would be a billable
   * request to a third party nobody asked for. This gate catches the empty slot;
   * a rejected key belongs to the Providers page's own Test.
   *
   * ## Three deliberate refusals
   *
   * - **`missing` per slot, not per provider.** LiveKit needs three values and
   *   any one of them is a credential that cannot connect, so the provider-level
   *   "something is stored" flag is the wrong question here.
   * - **A failing check refuses too**, following the Rust command's own rule that
   *   an unanswerable question must not open the gate. Swallowing that error and
   *   continuing is how a broken interpreter became a silent call.
   * - **It throws rather than returning a flag**, because `start()` already turns
   *   a thrown error into an ended session with a visible message -- which is the
   *   outcome this exists to produce.
   */
  private async preflight(): Promise<void> {
    let setup: SetupSnapshot;
    try {
      setup = await withTimeout(
        invoke<SetupSnapshot>("get_setup_status"),
        PREFLIGHT_TIMEOUT_MS,
        "Sayu's setup check did not answer.",
      );
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`Sayu could not check her setup, so this call was not started. ${detail}`);
    }

    if (setup.ready) {
      return;
    }

    const missing = setup.required
      .filter((item) => !item.local && (item.missing?.length ?? 0) > 0)
      .map((item) => `${item.label} (${(item.missing ?? []).join(", ")})`);

    if (setup.blocking.length > 0) {
      throw new Error(
        `Sayu's configuration is not valid, so this call was not started: ${setup.blocking[0]}`,
      );
    }
    if (missing.length > 0) {
      throw new Error(
        `Sayu can't start a call until ${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} set. Add the key in Settings, under Providers, then try again.`,
      );
    }
    throw new Error(
      "Sayu's setup is not finished, so this call was not started. Open Settings to complete it.",
    );
  }

  private async ensureWorker(sessionId: string, markLatency: (stage: string, details?: Record<string, unknown>) => void): Promise<void> {
    // No setup gate inside here any more. It used to run first, which put it
    // in front of the worker *and* the token on every wake; `start()` now runs
    // the gate in parallel with this method and awaits it before
    // `room.connect` — the first thing any of this touches. Nothing in this
    // method creates a room, so nothing here needs the gate's answer first.
    //
    // Never rejects: a spawn failure and a readiness timeout are both reported
    // and tolerated here (a worker started outside Tauri can serve the room
    // fine), and `start()` holds this promise alongside the connect path, where
    // an extra rejection would compete with the error the user actually sees.
    try {
      await withTimeout(invoke("start_agent"), WORKER_START_TIMEOUT_MS, "Couldn't start Sayu's voice worker.");
      markLatency("worker_started", { sessionId });
    } catch (error) {
      // `start_agent` only fails when the spawn itself failed, so there is no
      // managed worker whose readiness could ever be signalled -- waiting on the
      // gate below would block for its full timeout against nothing. Skip the
      // wait and go straight to token/connect/dispatch, which still reaches a
      // worker started elsewhere (e.g. `lk agent dev` in a terminal) and, when
      // there is genuinely none, fails at dispatch with the real cause instead.
      console.warn("[Voice] start_agent failed; a worker may already be running elsewhere", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    try {
      await withTimeout(invoke("wait_for_agent_worker"), WORKER_READY_TIMEOUT_MS, "Sayu's voice worker did not become ready.");
      markLatency("worker_ready", { sessionId });
    } catch (error) {
      console.warn("[Voice] Worker readiness timed out; continuing to dispatch", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Mint the next session's room, identity and token while the app is at rest.
   *
   * The mint is one Python interpreter launch, and it used to be the second
   * thing every wake paid for — serially, behind the setup gate and in front of
   * the connect. None of it is wake-dependent, so it is done at mount and again
   * after each session ends, and the wake path simply takes what is there.
   *
   * Failure is a warning, not an error: a prewarm that fails leaves `start()`
   * to mint inline — which is the slower path this optimisation was written
   * over, never a broken one.
   */
  prewarmSession(): Promise<void> {
    if (this.prewarmedSession && Date.now() - this.prewarmedSession.mintedAt < TOKEN_PREWARM_MAX_AGE_MS) {
      return Promise.resolve();
    }
    if (this.prewarmInFlight) {
      return this.prewarmInFlight;
    }
    const roomName = createRoomName();
    const identity = `user-${crypto.randomUUID().slice(0, 12)}`;
    const mintedAt = Date.now();
    this.prewarmInFlight = withTimeout(
      getLiveKitSession(roomName, identity),
      TOKEN_TIMEOUT_MS,
      "Couldn't create a secure voice session token.",
    )
      .then((access) => {
        this.prewarmedSession = { roomName, identity, access, mintedAt };
        console.info("[Voice] Session token prewarmed");
      })
      .catch((error) => {
        this.prewarmedSession = null;
        console.warn("[Voice] Token prewarm failed; the next call will mint inline", error);
      })
      .finally(() => {
        this.prewarmInFlight = null;
      });
    return this.prewarmInFlight;
  }

  /**
   * Take the prewarmed trio, if it is still young enough to use.
   *
   * Whole or not at all: the token only opens the room it was minted for, so a
   * stale or absent prewarm means `start()` generates its own names and mints
   * inline — still in parallel with the gate and the worker, never after them.
   * The stale token itself is dropped rather than returned: its room will never
   * exist, so there is nothing left for it to open.
   */
  private takePrewarmedSession() {
    const held = this.prewarmedSession;
    this.prewarmedSession = null;
    if (!held || Date.now() - held.mintedAt >= TOKEN_PREWARM_MAX_AGE_MS) {
      return null;
    }
    return held;
  }

  async start(interruptionMode: InterruptionMode = "barge_in", firstTurnUtterance?: string): Promise<void> {
    // Release any stuck lock from a previous failed session
    if (this.operationLock && this.activeSession) {
      if (!this.lockIsStuck()) {
        return;
      }
      console.warn("[Voice] Releasing a stuck operation lock; the previous connect never finished");
      this.operationLock = false;
      this.lockHeldAt = null;
    }

    // If there is an active session, stop it first - but don't block on it
    if (this.activeSession) {
      // Fire the stop but don't await it here - the UI should remain responsive
      this.stop().catch((e) => console.warn("[Voice] Stop previous session failed", e));
    }

    // Set lock and state for new session start
    this.operationLock = true;
    this.lockHeldAt = performance.now();
    const sessionId = crypto.randomUUID();
    // A prewarmed token arrives with the room and identity it was minted for,
    // so the trio is taken together or generated together — the token only
    // opens the room it names.
    const prewarmed = this.takePrewarmedSession();
    const roomName = prewarmed?.roomName ?? createRoomName();
    const identity = prewarmed?.identity ?? `user-${sessionId.slice(0, 12)}`;
    const latencyStartedAt = performance.now();
    const markLatency = (stage: string, details: Record<string, unknown> = {}) => {
      console.info("[Voice][Latency]", {
        sessionId,
        stage,
        elapsedMs: Math.round(performance.now() - latencyStartedAt),
        ...details,
      });
    };

    const session: SessionContext = {
      id: sessionId,
      generation: Date.now(),
      roomName,
      identity,
      room: new Room({ adaptiveStream: true, dynacast: true }),
      remoteAudioElements: new Set(),
      audioElementsByTrack: new Map(),
      attachedTrackSids: new Set(),
      transcriptMessageIds: new Set(),
      agentConnected: false,
      muted: false,
      disposed: false,
    };

    const generation = ++this.generation;
    session.generation = generation;
    this.activeSession = session;
    this.startedAt = Date.now();
    this.setState("connecting");

    const ownsSession = () => this.isCurrentSession(session);

    const attachAudio = (track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant) => {
      const existing = session.audioElementsByTrack.get(publication.trackSid);
      if (track.kind !== Track.Kind.Audio || !isAgent(participant) || !ownsSession() || (existing && !existing.ended)) {
        return;
      }
      if (existing) {
        session.remoteAudioElements.delete(existing);
        existing.remove();
      }

      session.attachedTrackSids.add(publication.trackSid);
      const element = track.attach();
      element.autoplay = true;
      session.remoteAudioElements.add(element);
      session.audioElementsByTrack.set(publication.trackSid, element);
      console.info("[Voice] Audio attached", { sessionId, trackSid: publication.trackSid });
      markLatency("agent_audio_attached", { trackSid: publication.trackSid });
      this.setState("speaking");

      const logMediaEvent = (eventName: string) => {
        console.info("[Voice][Audio]", { sessionId, trackSid: publication.trackSid, event: eventName });
      };
      element.addEventListener("playing", () => logMediaEvent("playing"));
      element.addEventListener("stalled", () => logMediaEvent("stalled"));
      element.addEventListener("waiting", () => logMediaEvent("waiting"));
      element.addEventListener("error", () => logMediaEvent("error"));
      element.addEventListener(
        "ended",
        () => {
          logMediaEvent("ended");
          session.remoteAudioElements.delete(element);
          if (session.audioElementsByTrack.get(publication.trackSid) === element) {
            session.audioElementsByTrack.delete(publication.trackSid);
            session.attachedTrackSids.delete(publication.trackSid);
          }
          element.remove();
          // Stop metering only once the *last* audio element is gone. Detaching on
          // the first `ended` would tear the monitor down out from under a
          // replacement track that had already attached, leaving the avatar
          // permanently silent for a session that is working fine.
          if (session.remoteAudioElements.size === 0) {
            // Audio level monitor detached
      console.info("[Voice][Latency]", {
      sessionId: session.id,
      stage: "audio_level_detached",
      elapsedMs: 0,
    });
    this.audioLevel.detach();
          }
          if (ownsSession()) {
            this.setState("listening");
          }
        },
        { once: true },
      );

      void element.play().catch(() => {
        logMediaEvent("play_rejected");
        if (ownsSession()) {
          void this.handleFailure("Sayu connected, but audio playback was blocked.");
        }
      });

      // Start measuring her voice.
      //
      // `track.mediaStream` is the same samples the element is about to play, so
      // the meter and the speaker cannot disagree — which is the failure you get
      // from a second `getUserMedia`, and the reason the meter is a tap on this
      // track rather than an independent capture.
      //
      // Attached after `play()` and not before: `mediaStream` exists as soon as
      // the track is attached, and a monitor started earlier would spend its
      // first frames on a stream with no audio in it yet.
      this.audioLevel.attach(track.mediaStream);
    };

    const handlePublished = (publication: RemoteTrackPublication, participant: RemoteParticipant) => {
      if (publication.kind !== Track.Kind.Audio || !isAgent(participant) || !ownsSession()) {
        return;
      }

      if (publication.track) {
        attachAudio(publication.track, publication, participant);
      } else {
        publication.setSubscribed(true);
      }
    };

    const handleAgent = (participant: RemoteParticipant) => {
      if (!isAgent(participant) || !ownsSession()) {
        return;
      }

      session.agentConnected = true;
      if (session.agentTimer !== undefined) {
        window.clearTimeout(session.agentTimer);
      }

      console.info("[Voice] Agent joined", { sessionId: session.id, identity: participant.identity });
      markLatency("agent_joined", { identity: participant.identity });
      this.setState("connected");
      this.setState("listening");
      participant.audioTrackPublications.forEach((publication) => handlePublished(publication, participant));
    };

    const handleSubscribed = (track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant) => {
      attachAudio(track, publication, participant);
    };

    const handleUnsubscribed = (track: RemoteTrack, publication?: RemoteTrackPublication) => {
      if (!ownsSession()) {
        return;
      }
      const trackSid = publication?.trackSid ?? track.sid;
      console.info("[Voice][Audio]", { sessionId: session.id, trackSid, event: "unsubscribed" });
      markLatency("agent_track_unsubscribed", { trackSid });
      if (!trackSid) {
        track.detach().forEach((element) => {
          session.remoteAudioElements.delete(element);
          element.remove();
        });
        return;
      }
      session.attachedTrackSids.delete(trackSid);
      const attached = session.audioElementsByTrack.get(trackSid);
      if (attached) {
        session.audioElementsByTrack.delete(trackSid);
        session.remoteAudioElements.delete(attached);
        attached.remove();
      }
      track.detach().forEach((element) => {
        session.remoteAudioElements.delete(element);
        element.remove();
      });
      if (session.remoteAudioElements.size === 0 && ownsSession()) {
        this.setState("listening");
      }
    };

    /**
     * The room is gone, and so is the session that owned it.
     *
     * This used to only set the status, which left `activeSession` pointing at
     * a room that no longer exists — so `isActive` stayed `true`, the island
     * dropped every later `wake` event, `useLocalMedia` never released the
     * camera, and `syncWakeSuppression` kept the detector muted **forever**:
     * it derives suppression from `activeSession`, and only `cleanupSession`
     * ever resumes it. One dropped room would have silenced the wake word with
     * nothing on screen to say why, which is precisely the failure ADR-0009 #4
     * exists to make legible.
     *
     * Safe to run here rather than only from `stop()`: intentional teardown
     * calls `removeAllListeners()` *before* `disconnectRoom()`, so this handler
     * cannot fire during a session we are already ending. It firing at all
     * means LiveKit gave up — `Reconnecting` is the recoverable state, and
     * that has its own handler.
     */
    const handleDisconnected = () => {
      if (ownsSession()) {
        console.info("[Voice] Room disconnected", { sessionId: session.id, room: roomName });
        void this.cleanupSession(session, "room disconnected");
      }
    };

    const handleReconnecting = () => {
      if (ownsSession()) {
        this.setState("connecting");
      }
    };

    /**
     * Sayu's spoken words, as text.
     *
     * ## Why this is still on the deprecated `TranscriptionReceived`
     *
     * The modern replacement is a `registerTextStreamHandler("lk.transcription", …)`
     * on the room, and it is deliberately *not* used. With the defaults this
     * project runs, the agent publishes the same words twice:
     *
     * - `RoomIO` builds a `_ParticipantTranscriptionOutput` and drives
     *   `capture_text()`, which writes to the `lk.transcription` text stream.
     * - Because `sync_transcription` is left at its default, it *also* builds a
     *   `TranscriptSynchronizer`, whose `push_text`/`flush` call the deprecated
     *   `room.local_participant.publish_transcription()` — which is what raises
     *   `TranscriptionReceived` here.
     *
     * Both carry the same content, so registering the stream handler alongside
     * this would post every message twice. Migrating means setting
     * `sync_transcription=False` in `agent/pipeline/pipeline_factory.py` first, which is an
     * agent-side change and therefore out of scope for a frontend pass.
     *
     * The `deprecated` tag is a warning, not a removal: the event still fires on
     * 1.8.3, and it is the only channel that delivers this content. What is *not*
     * delivered here is the user's own speech — the agent consumes user STT
     * internally as `user_input_transcribed` and never republishes it — so the
     * branch that would mark a message `role: "user"` from this event cannot fire
     * today. It is kept because the day the agent does publish it, the transcript
     * should already be able to show it; dropping the branch would lose the text
     * rather than merely mislabel it.
     */
    const handleTranscription = (segments: TranscriptionSegment[], participant?: Participant) => {
      if (!ownsSession() || !participant) {
        return;
      }

      const text = segments.map((segment) => segment.text).join(" ").trim();
      if (!text) {
        return;
      }

      const message: VoiceMessage = {
        role: isAgent(participant) ? "sayuri" : "user",
        content: text,
        timestamp: new Date(),
        type: "voice",
        status: segments.every((segment) => segment.final) ? "complete" : "processing",
        sessionId: session.id,
      };

      const rawId = segments[0]?.id;
      if (rawId) {
        if (session.transcriptMessageIds.has(rawId)) {
          this.callbacks.onUpdateMessage(rawId, message as Partial<Record<string, unknown>>);
        } else {
          session.transcriptMessageIds.add(rawId);
          this.callbacks.onMessage({ ...message, id: rawId } as Record<string, unknown>);
        }
      } else {
        this.callbacks.onMessage(message as Record<string, unknown>);
      }
    };

    const handleDataReceived = (payload: Uint8Array, participant?: RemoteParticipant, _kind?: unknown, topic?: string) => {
      if (
        !ownsSession() ||
        !participant ||
        !isAgent(participant) ||
        (topic !== "sayuri.emotion" &&
          topic !== "sayuri.tool" &&
          topic !== "sayuri.notice" &&
          topic !== TOPIC_PERMISSION &&
          topic !== TOPIC_BROWSER &&
          topic !== TOPIC_SCREEN &&
          topic !== TOPIC_TRANSCRIPT)
      ) {
        return;
      }

      const receivedAt = performance.now();
      if (EMOTION_DEBUG) console.info("[Voice] data packet received", { sessionId: session.id, topic, sender: participant.identity, receivedAt });
      try {
        const decoded = JSON.parse(new TextDecoder().decode(payload)) as {
          type?: string;
          payload?: Partial<LumineEmotionIntent> & { primary?: string; source?: string };
        } & BrowserPreviewPayload & ScreenStatePayload;
        if (topic === TOPIC_SCREEN) {
          const state = parseScreenState(
            { ...decoded, received_at: Date.now() },
            session.id,
          );
          if (state) {
            this.callbacks.onScreenState?.(state);
          }
          return;
        }
        if (topic === TOPIC_BROWSER) {
          const preview = parseBrowserPreview(
            { ...decoded, received_at: Date.now() },
            session.id,
          );
          if (preview) {
            this.callbacks.onBrowserPreview?.(preview);
          }
          return;
        }
        if (topic === TOPIC_TRANSCRIPT) {
          const utterance = parseUserTranscript(decoded);
          if (!utterance) return;
          // Same words, later revision: patch the row rather than adding a
          // second one. `status` is what the bubble uses to tell a live sentence
          // from a committed one.
          const message: VoiceMessage = {
            role: "user",
            content: utterance.text,
            timestamp: new Date(),
            type: "voice",
            status: utterance.final ? "complete" : "processing",
            sessionId: session.id,
          };
          if (session.transcriptMessageIds.has(utterance.id)) {
            this.callbacks.onUpdateMessage(utterance.id, message as Partial<Record<string, unknown>>);
          } else {
            session.transcriptMessageIds.add(utterance.id);
            this.callbacks.onMessage({ ...message, id: utterance.id } as Record<string, unknown>);
          }
          return;
        }
        if (topic === "sayuri.tool") {
          const toolEvent = parseToolStatus(decoded, session.id);
          if (toolEvent) {
            this.callbacks.onToolEvent(toolEvent);
          }
          return;
        }
        if (topic === "sayuri.notice") {
          const notice = parseNotice(decoded, session.id);
          if (notice) {
            this.callbacks.onNotice(notice);
          }
          return;
        }
        if (topic === TOPIC_PERMISSION) {
          const request = parsePermission(decoded, session.id);
          if (request) {
            this.callbacks.onPermission(request);
          }
          return;
        }
        if (decoded.type !== "sayuri.emotion" || !decoded.payload) {
          return;
        }
        const emotion = resolveEmotionIntent(decoded.payload);
        if (EMOTION_DEBUG) console.info("[Emotion] parsed", emotion);
        this.callbacks.onEmotion(emotion);
      } catch (error) {
        console.warn("[Voice] Ignoring malformed data event", error);
      }
    };

    const room = session.room;
    room.on(RoomEvent.ParticipantConnected, handleAgent);
    room.on(RoomEvent.TrackPublished, handlePublished);
    room.on(RoomEvent.TrackSubscribed, handleSubscribed);
    room.on(RoomEvent.TrackUnsubscribed, handleUnsubscribed);
    room.on(RoomEvent.Disconnected, handleDisconnected);
    room.on(RoomEvent.Reconnecting, handleReconnecting);
    room.on(RoomEvent.TranscriptionReceived, handleTranscription);
    room.on(RoomEvent.DataReceived, handleDataReceived);

    try {
      console.info("[Voice] Creating session", { sessionId, room: roomName, identity });
      markLatency("creating_session");

      // The setup gate, the worker and the token each spawn a Python
      // interpreter, and they used to run one after another — gate, then
      // start, then readiness, then mint — so all three sat in front of the
      // first connect on every wake. None of them creates a room: the gate
      // only has to win before `room.connect`, the worker only before the
      // dispatch, and the token only before the connect it is for. So they
      // start together and are awaited where each one starts to matter.
      //
      // The worker half keeps the lifecycle rules it always had: `start_agent`
      // is idempotent (it returns the existing status if the managed child is
      // alive) and it hands the child the app's config path plus any keyring
      // credentials, so the worker reads the settings the UI shows. A worker
      // already running from `lk agent dev` is not visible to Rust and will
      // briefly coexist with this one; LiveKit dispatches a room to a single
      // agent, so the second simply idles.
      const gate = this.preflight();
      // The address comes back with the token rather than from a `VITE_`
      // variable: a build-time variable is whatever the building machine had,
      // and a released installer without one refused every call with
      // "LiveKit is not configured" for keys the user had already entered.
      // Both halves are one credential, so they are read once, together.
      //
      // Handled here as well as awaited below: if the gate refuses first, this
      // start returns without ever awaiting the mint, and a rejection nothing
      // listens to would be an unhandled one about a failure that never
      // mattered — the gate's own error is the sentence the user sees.
      const minted = prewarmed
        ? Promise.resolve(prewarmed.access)
        : withTimeout(getLiveKitSession(roomName, identity), TOKEN_TIMEOUT_MS, "Couldn't create a secure voice session token.");
      void minted.catch(() => undefined);
      const worker = this.ensureWorker(sessionId, markLatency);

      await gate;
      markLatency("setup_ready");
      if (!ownsSession()) {
        return;
      }

      const access = await minted;
      markLatency("token_ready", { prewarmed: prewarmed !== null });
      if (!ownsSession()) {
        return;
      }

      console.info("[Voice] Starting session", { sessionId, room: roomName });
      await withTimeout(room.connect(access.url, access.token), CONNECT_TIMEOUT_MS, "Couldn't connect to LiveKit.");
      markLatency("room_connected");
      if (!ownsSession()) {
        return;
      }

      this.muted = false;
      this.setState("initializing");

      session.agentTimer = window.setTimeout(() => {
        if (!ownsSession() || session.agentConnected) {
          return;
        }

        void this.handleFailure("Sayu's voice service did not join the session.");
      }, AGENT_TIMEOUT_MS);

      // The microphone and the dispatch do not depend on each other, so they
      // run together: dispatch asks LiveKit to send the worker to this room and
      // needs no track from us, and the worker needs no audio from us to greet
      // — the first-turn utterance travels in dispatch metadata. The dispatch
      // does wait on the worker's readiness, which `ensureWorker` above is
      // still holding.
      const microphone = withTimeout(
        room.localParticipant.setMicrophoneEnabled(true),
        MICROPHONE_TIMEOUT_MS,
        "Sayu couldn't turn on the microphone.",
      ).then(() => {
        markLatency("microphone_ready");
      });
      const dispatched = worker
        .then(() =>
          withTimeout(
            invoke<string>("dispatch_agent", { room: roomName, metadata: interruptionMetadata(interruptionMode, firstTurnUtterance) }),
            DISPATCH_TIMEOUT_MS,
            "Sayu's voice service could not be dispatched.",
          ),
        )
        .then(() => {
          markLatency("agent_dispatched", { interruptionMode });
        });

      await Promise.all([microphone, dispatched]);
      if (!ownsSession()) {
        return;
      }

      console.info("[Voice] Agent dispatched", { sessionId, room: roomName, agent: "sayuri" });
      this.setState("connecting");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Sayu voice session failed.";
      if (ownsSession()) {
        await this.handleFailure(message);
      }
    } finally {
      this.operationLock = false;
      this.lockHeldAt = null;
    }
  }

  async stop(): Promise<void> {
    const session = this.activeSession;
    if (!session) {
      return;
    }

    const active = this.activeSession;
    const generation = session.generation;

    // Update UI state immediately - session is ending
    this.state = "ending";
    this.error = null;
    this.publish();

    // Clear the active session reference immediately so UI can update
    this.activeSession = null;
    this.startedAt = null;
    this.muted = false;
    this.error = null;
    this.publish();

    // Perform async cleanup without blocking the UI
    if (active) {
      try {
        await this.cleanupSession(active, "user stopped session");
      } catch (error) {
        console.warn("[Voice] Session cleanup failed", error);
      }
    }

    // A `start()` may have begun a newer session while this cleanup ran: it
    // fires `stop()` without awaiting it and then takes the lock for itself.
    // Resetting the shared lock and state here would release that lock and
    // report the new session as `disconnected` underneath it.
    if (this.activeSession !== null) {
      return;
    }

    // Reset lock and state after cleanup completes
    this.operationLock = false;
    this.lockHeldAt = null;
    this.generation = Math.max(this.generation, generation + 1);
    this.state = "disconnected";
    this.publish();
  }

  async setMuted(muted: boolean): Promise<void> {
    const session = this.activeSession;
    if (!session || session.disposed) {
      return;
    }

    await session.room.localParticipant.setMicrophoneEnabled(!muted);
    session.muted = muted;
    this.muted = muted;
    this.publish();
  }

  /**
   * Whether a typed message can reach Sayu right now.
   *
   * A getter rather than a value the UI keeps in step, because the two drift: a
   * `canSendText` boolean held in state is a second copy of a fact the manager
   * already knows, and the copy is wrong for exactly as long as a call ends
   * between the render and the click.
   */
  get canSendText(): boolean {
    const session = this.activeSession;
    return Boolean(session && !session.disposed && this.state !== "ending" && session.agentConnected);
  }

  /**
   * Say something to Sayu in text.
   *
   * This is a real turn, not a local note. `lk.chat` is the topic `RoomIO`
   * registers on the agent side unconditionally, so the text arrives as a
   * `TextInputEvent` and the model answers it in her own voice — the same
   * pipeline, the same persona, the same tools. Nothing on the Python side had
   * to change for that to be true, which is why it was worth checking the
   * installed agent rather than adding an endpoint.
   *
   * ## Why the topic is explicit
   *
   * `sendText` with no options defaults to `lk.chat`, so naming it looks
   * redundant. It is named anyway, because this is the one place where a silent
   * default change would be invisible: send to the wrong topic and the message
   * vanishes with no error on either side, which reads as "the app is broken"
   * rather than as "the topic was wrong". The constant is imported from the
   * client's own types so a rename upstream is a compile error here.
   *
   * ## Why the return value is a boolean and not a throw
   *
   * The caller is a composer, and a composer must not be able to take the
   * session down by being submitted at the wrong moment. A rejected promise
   * inside an input handler is an unhandled rejection; a `false` is something the
   * UI can leave the draft alone and say nothing about.
   */
  async sendText(text: string): Promise<boolean> {
    const trimmed = text.trim();
    if (!trimmed) return false;

    const session = this.activeSession;
    if (!session || session.disposed || !this.canSendText) {
      this.error = "There is no open call to send that to.";
      this.callbacks.onError(this.error);
      this.publish();
      return false;
    }

    try {
    await session.room.localParticipant.sendText(trimmed, { topic: TOPIC_CHAT });
      return true;
    } catch (error) {
      // Reported rather than swallowed. A typed message that fails to send is the
      // one failure where the user has no other way to find out — they pressed
      // Enter, the draft cleared, and Sayu said nothing.
      console.warn("[Voice] Text send failed", error);
      this.error = "That message did not reach Sayu.";
      this.callbacks.onError(this.error);
      this.publish();
      return false;
    }
  }

  /**
   * Answer one pending approval card: `approve` or `deny`.
   *
   * Reliability matters more than latency here, so the packet is published
   * reliable -- a lost *approval* would leave the worker waiting out its
   * deadline and then refuse, which is safe but is a question the user already
   * answered. A lost refusal would have the same shape from the other side.
   *
   * The id travels verbatim. It is a single-use token the worker minted for
   * this session; the worker decides whether it is still pending, still inside
   * its window, and its own. This method does not and cannot confirm that --
   * the caller removes the card because the answer was *sent*, and the worker's
   * deadline is what makes a no-op impossible to mistake for a success for long.
   *
   * Boolean rather than a throw for the same reason `sendText` is: a click
   * handler must not be able to take the session down by firing at the wrong
   * moment. `false` leaves the card on screen so the user can try again.
   */
  async sendPermission(requestId: string, decision: "approve" | "deny"): Promise<boolean> {
    const session = this.activeSession;
    if (!session || session.disposed || !requestId) {
      this.error = "That approval window has closed.";
      this.callbacks.onError(this.error);
      this.publish();
      return false;
    }

    try {
      const payload = new TextEncoder().encode(
        JSON.stringify({ type: "permission_response", id: requestId, decision }),
      );
    await session.room.localParticipant.publishData(payload, {
        reliable: true,
        topic: TOPIC_PERMISSION,
      });
      return true;
    } catch (error) {
      console.warn("[Voice] Permission answer failed", error);
      this.error = "That answer did not reach Sayu.";
      this.callbacks.onError(this.error);
      this.publish();
      return false;
    }
  }

  /**
   * Tell the worker what the operating system said about a capture.
   *
   * The relay is one-way and deliberately quiet: the worker owns the state
   * machine, the app owns the capture, and neither can observe the other's half.
   * A capture that succeeds, one the OS refuses, and one that fails because no
   * device exists are three different answers to "why are there no frames", and
   * the model only has the frame stream to go on.
   *
   * Boolean, like `sendPermission`, but for a different reason: this reports
   * something that already happened, so a failure to deliver changes nothing the
   * user needs to act on. It must not raise, set `this.error`, or surface a
   * toast — a background state report that interrupts is worse than one that
   * was lost, and the worker's own phase still tells the truth either way.
   *
   * `message` is the app's own sentence for a failure, carried so the Activity
   * page can show the reason rather than the word `error`.
   */
  async sendVisionState(state: "enabled" | "denied" | "error", message?: string): Promise<boolean> {
    const session = this.activeSession;
    if (!session || session.disposed) return false;

    try {
      const payload = new TextEncoder().encode(JSON.stringify(message ? { state, message } : { state }));
    await session.room.localParticipant.publishData(payload, {
        reliable: true,
        topic: TOPIC_VISION,
      });
      return true;
    } catch (error) {
      console.warn("[Voice] Vision state report failed", error);
      return false;
    }
  }

  /**
   * Put a captured stream into the room, replacing whatever video was there.
   *
   * The caller owns the `MediaStream` -- it came from `useLocalMedia`, which is
   * also what stops it. This only wraps and publishes, so there is one capture
   * and one teardown rather than a second one hidden inside LiveKit's own
   * `setScreenShareEnabled`, whose tracks this module would not be able to
   * release.
   *
   * Publishing the previous source first would be the more polite order, but it
   * would also leave a window where both are live and the model is looking at
   * the outgoing one. Unpublishing first costs a frame of nothing.
   */
  async publishVideo(source: "camera" | "screen", stream: MediaStream): Promise<boolean> {
    const session = this.activeSession;
    if (!session || session.disposed) {
      return false;
    }
    // Nothing to publish if the capture produced no video track. A `MediaStream`
    // with only audio is a legal thing to hand this function, and wrapping its
    // `undefined` would fail somewhere less obvious than here.
    const mediaTrack = stream.getVideoTracks()[0];
    if (!mediaTrack) {
      this.error = "The capture produced no video to share.";
      this.callbacks.onError(this.error);
      this.publish();
      return false;
    }
    try {
      await this.unpublishFrom(session);
      // `userProvidedTrack` is true because the track was captured by
      // `useLocalMedia` rather than created by LiveKit, which is what tells the
      // SDK not to try to manage its lifecycle itself.
      const track = new LocalVideoTrack(mediaTrack, undefined, true);
    await session.room.localParticipant.publishTrack(track, { source: source === "screen" ? Track.Source.ScreenShare : Track.Source.Camera });
      session.publishedVideo = track;
      session.publishedVideoSource = source;
      return true;
    } catch {
      // The message names the camera even for a screen share, because this is
      // reached when the room rejected the track rather than when the capture
      // failed -- and the capture's own failures are reported by
      // `useLocalMedia`, which is the only thing that can tell them apart.
      this.error = "The capture could not be shared with Sayu.";
      this.callbacks.onError(this.error);
      this.publish();
      return false;
    }
  }

  /**
   * Take the published video back out and stop the track.
   *
   * `unpublish` does not stop the underlying media, so the `stop()` here is what
   * actually turns the camera light off. Skipping it is how a desktop app ends
   * up recording to nobody.
   *
   * Takes the session explicitly rather than reading `activeSession`, because
   * teardown runs against a captured session that may already have been
   * replaced. Reading the field there would unpublish the *new* session's
   * camera, or nothing at all, depending on timing.
   */
  private async unpublishFrom(session: SessionContext | null): Promise<void> {
    const track = session?.publishedVideo;
    if (!session || !track) return;
    session.publishedVideo = undefined;
    session.publishedVideoSource = undefined;
    try {
    await session.room.localParticipant.unpublishTrack(track, true);
    } catch {
      // The room may already be gone. The track still has to be stopped, so this
      // is swallowed rather than propagated -- there is nothing left to publish to.
    }
  }

  async unpublishVideo(): Promise<void> {
    await this.unpublishFrom(this.activeSession);
  }

  private async handleFailure(message: string) {
    const session = this.activeSession;
    if (!session) {
      this.error = message;
      this.state = "error";
      this.publish();
      this.callbacks.onError(message);
      return;
    }

    this.activeSession = null;
    this.error = message;
    this.state = "error";
    this.publish();
    this.callbacks.onError(message);
    await this.cleanupSession(session, message);
    this.operationLock = false;
    this.lockHeldAt = null;
    this.state = "disconnected";
  }
}
