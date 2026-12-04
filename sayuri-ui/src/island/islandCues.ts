/**
 * What the island says, and what it is saying it about.
 *
 * Kept apart from the component for the same reason the settings keep their
 * derivation functions in `features/`: the copy, the icon choice and the
 * precedence between two sources of truth are decisions worth reading on their
 * own, and a file that is 60% comment is easier to audit than a file that is 60%
 * JSX.
 *
 * Nothing here imports from the dashboard. The island is its own bundle with its
 * own window, and `scripts/verify-island-boundary.mts` fails the build if a
 * `pages/` or `features/settings/` module ever reaches it.
 */

/**
 * Every look the island has.
 *
 * `RESULT` is new and is not a lifecycle state: it is the few seconds after a
 * tool call ends, when the useful thing on screen is what happened rather than
 * what she is doing. The lifecycle has no word for it because the companion is
 * still `LISTENING` — the *activity* finished, not the conversation.
 */
export type IslandState =
  | "SLEEPING"
  | "WAKING"
  | "LISTENING"
  | "THINKING"
  | "EXECUTING"
  | "SPEAKING"
  | "IDLE"
  | "ERROR"
  | "RESULT";

/** The one-line status, in the two registers the island has room for. */
export const ISLAND_COPY: Record<IslandState, { title: string; detail: string; label: string }> = {
  SLEEPING: { title: "Sayu", detail: "Ready when you are", label: "Asleep" },
  WAKING: { title: "I'm here", detail: "Getting ready to listen", label: "Waking" },
  LISTENING: { title: "Listening", detail: "Go ahead, I'm with you", label: "Listening" },
  THINKING: { title: "Thinking", detail: "Putting it together", label: "Thinking" },
  EXECUTING: { title: "On it", detail: "Taking care of that now", label: "Working" },
  SPEAKING: { title: "Speaking", detail: "Here's what I found", label: "Speaking" },
  IDLE: { title: "I'm here", detail: "What else can I help with?", label: "Here" },
  ERROR: { title: "A little hiccup", detail: "I couldn't finish that just now", label: "Problem" },
  RESULT: { title: "Done", detail: "That's finished", label: "Done" },
};

/** The glyph vocabulary the island draws itself. Small on purpose. */
export type IslandGlyph =
  | "search"
  | "globe"
  | "app"
  | "message"
  | "music"
  | "desktop"
  | "task"
  | "weather"
  | "news"
  | "memory"
  | "window"
  | "stop"
  | "tool";

/**
 * A tool id, as a person would describe the wait.
 *
 * The worker's ids are the contract (`agent/tools/tools_registry.py`); this is a
 * second table for the same reason `tool_catalog.py` has cards: an id is not a
 * sentence. The fallback humanises rather than hiding an unknown tool, because
 * "Working" alone tells the user nothing about what she is touching.
 */
const TOOL_CUES: Record<string, { label: string; glyph: IslandGlyph }> = {
  search_web: { label: "Searching the web", glyph: "search" },
  get_weather: { label: "Checking the weather", glyph: "weather" },
  get_news: { label: "Reading the news", glyph: "news" },
  recall_persona: { label: "Remembering", glyph: "memory" },
  find_app: { label: "Looking for an app", glyph: "app" },
  open_app: { label: "Opening an app", glyph: "app" },
  manage_window: { label: "Arranging windows", glyph: "window" },
  desktop_control: { label: "Using the desktop", glyph: "desktop" },
  browse: { label: "In the browser", glyph: "globe" },
  web_control: { label: "In the browser", glyph: "globe" },
  run_task: { label: "Working through it", glyph: "task" },
  cancel_task: { label: "Stopping", glyph: "stop" },
  play_media: { label: "Playing music", glyph: "music" },
  send_whatsapp: { label: "Sending a message", glyph: "message" },
  whatsapp_read: { label: "Reading messages", glyph: "message" },
  whatsapp_chats: { label: "Checking chats", glyph: "message" },
  whatsapp_account: { label: "Checking WhatsApp", glyph: "message" },
};

export function describeTool(name: string): { label: string; glyph: IslandGlyph } {
  const known = TOOL_CUES[name];
  if (known) return known;
  const humanised = name.replace(/[_-]+/g, " ").trim();
  if (!humanised) return { label: "Working", glyph: "tool" };
  return { label: `Working on ${humanised}`, glyph: "tool" };
}

/** What the island is doing right now, as one replaceable record. */
export type IslandActivity = {
  /** Unique per record, so a repeat of the same tool still re-opens the row. */
  key: string;
  tool: string;
  label: string;
  glyph: IslandGlyph;
  /** The step's own sentence, when the record is one. Never the payload. */
  detail: string | null;
  status: "running" | "done" | "failed";
  step: { index: number; total: number } | null;
  at: number;
};

/** The short-lived summary after a tool call ends. */
export type IslandResult = {
  ok: boolean;
  label: string;
  detail: string | null;
  at: number;
};

/** The narrow shape of a worker tool record this module needs. */
export type IslandToolRecord = {
  id: string;
  name: string;
  status: "started" | "completed" | "failed" | "done";
  action?: string;
  index?: number;
  total?: number;
  message: string;
  timestamp?: Date | string;
};

/**
 * A worker record, as an activity.
 *
 * A record with `action` is a *step* inside a call rather than the call itself
 * (the worker reuses `started`/`failed` and closes a step with `done`), so the
 * step's own sentence is preferred over the call's label. That is the whole
 * difference between a six-second pause and a sequence somebody can follow.
 */
export function activityFromRecord(record: IslandToolRecord): IslandActivity {
  const cue = describeTool(record.name);
  const step =
    typeof record.index === "number" && typeof record.total === "number" && record.total > 1
      ? { index: record.index, total: record.total }
      : null;
  return {
    key: `${record.id}:${record.status}:${record.action ?? ""}`,
    tool: record.name,
    label: record.action ? capitalise(record.action) : cue.label,
    glyph: cue.glyph,
    detail: record.action ? record.message || null : null,
    status: record.status === "failed" ? "failed" : record.status === "started" ? "running" : "done",
    step,
    at: Date.now(),
  };
}

function capitalise(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/**
 * Voice status -> what the island shows, for the states the connection knows
 * better than the lifecycle.
 *
 * `null` means "the lifecycle has the better answer". The two non-null entries
 * are the facts a worker record cannot report: `speaking` is the audio element's
 * own fact, and `error` is the room's. `listening` is `null` on purpose — a
 * joined room sits in `listening` while she is thinking, so preferring the
 * connection made `THINKING` and `EXECUTING` unreachable.
 */
export const ISLAND_STATE_BY_VOICE: Record<string, IslandState | null> = {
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

/**
 * The one look the island has, from every source it has.
 *
 * The order is the whole design. A connection failure outranks everything — it
 * is the only state where nothing else can proceed. A running tool outranks the
 * lifecycle, because the lifecycle is still `LISTENING` underneath it. Speech
 * outranks a finished result, because she is talking *about* that result. Only
 * then does the result take the screen for its few seconds.
 */
export function resolvePhase(input: {
  voiceError: string | null;
  voiceState: string;
  lifecycle: IslandState;
  activity: IslandActivity | null;
  result: IslandResult | null;
}): IslandState {
  if (input.voiceError) return "ERROR";
  if (input.activity?.status === "running") return "EXECUTING";
  const fromVoice = ISLAND_STATE_BY_VOICE[input.voiceState] ?? input.lifecycle;
  if (fromVoice === "SPEAKING") return "SPEAKING";
  if (input.result) return "RESULT";
  return fromVoice;
}

/**
 * Whether this look is worth growing for.
 *
 * A live activity, a result and a problem are the three things a person would
 * want to read without asking; everything else is glanceable in the pill. The
 * manual click is the escape hatch, not the default.
 */
export function wantsExpanded(phase: IslandState, activity: IslandActivity | null): boolean {
  if (phase === "ERROR" || phase === "RESULT") return true;
  return activity?.status === "running";
}

/** Long strings are clamped in CSS, but the state must not carry 400 characters of payload. */
export function clampLine(value: string | null | undefined, limit = 180): string | null {
  if (!value) return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1).trimEnd()}…` : trimmed;
}
