import { SETTINGS_SECTIONS, type SettingsSection } from "./SettingsNav";

/**
 * Everything Settings can find, in one list.
 *
 * ## Why an index rather than scanning the DOM
 *
 * The pages are rendered one at a time — the dialog only mounts the section you
 * are looking at — so there is nothing in the document to search. A search box
 * that only looked at the open page would find "Microphone" on the Wake screen
 * and nothing at all from the Providers screen, which is exactly backwards: the
 * reason somebody searches is that they do not know which screen it is on.
 *
 * So the list is explicit, next to the navigation, and each entry names the
 * route it belongs to. That also makes the vocabulary the user's rather than the
 * code's: "wake word" finds Wake even though the heading says "Wake phrase",
 * and "api key" finds Providers even though the rail says "Providers".
 *
 * A result with a `target` is a *setting*: the dialog highlights that row when
 * it lands. A result without one is a screen or a tab, which is still a useful
 * answer and one that must not pretend to point at a control.
 */
export type SettingsEntry = {
  id: string;
  section: SettingsSection;
  tab: string | null;
  label: string;
  description: string;
  keywords: string[];
  /**
   * The `id` of the `SettingRow` this entry points at, when it points at one.
   *
   * Named rather than derived from `id`, because a screen-level entry and a
   * setting-level entry can share a label ("Wake phrase") and because the row is
   * a component's concern, not the index's.
   */
  target: string | null;
};

const ENTRIES: SettingsEntry[] = [
  // --- Voice ---------------------------------------------------------------
  {
    id: "voice.profile",
    section: "voice",
    tab: null,
    label: "Active profile",
    description: "Which complete stack of models the next conversation uses.",
    keywords: ["profile", "active", "duplicate", "delete", "switch"],
    target: "voice.activeProfile",
  },
  {
    id: "voice.name",
    section: "voice",
    tab: null,
    label: "Profile name",
    description: "What this configuration is called in the list.",
    keywords: ["rename", "name", "label"],
    target: "voice.profileName",
  },

  // --- Models --------------------------------------------------------------
  {
    id: "models.stack",
    section: "models",
    tab: "llm",
    label: "Stack type",
    description: "Pipeline of separate stages, or one realtime model that does all three.",
    keywords: ["realtime", "pipeline", "stack", "mode", "architecture"],
    target: "models.stackType",
  },
  {
    id: "models.stt",
    section: "models",
    tab: "stt",
    label: "Speech to text model",
    description: "The model that turns what you say into text.",
    keywords: ["transcription", "whisper", "deepgram", "stt", "recognition", "language"],
    target: null,
  },
  {
    id: "models.llm",
    section: "models",
    tab: "llm",
    label: "Language model",
    description: "The model that decides what Sayu says.",
    keywords: ["openai", "google", "ollama", "gpt", "gemini", "thinking", "reasoning", "temperature"],
    target: null,
  },
  {
    id: "models.tts",
    section: "models",
    tab: "tts",
    label: "Speech synthesis model",
    description: "The voice that speaks the reply.",
    keywords: ["voice", "cartesia", "elevenlabs", "tts", "speed", "emotion", "audio path"],
    target: null,
  },
  {
    id: "models.vad",
    section: "models",
    tab: "vad",
    label: "Turn detection",
    description: "How Sayu decides you have finished speaking.",
    keywords: ["vad", "silence", "turn", "endpointing"],
    target: null,
  },
  {
    id: "models.interruption",
    section: "models",
    tab: "vad",
    label: "Interruption",
    description: "Whether talking over Sayu cuts her off mid-sentence or waits for the end.",
    keywords: ["barge in", "interrupt", "cut off", "finish response", "talk over"],
    target: "models.interruption",
  },

  // --- Providers -----------------------------------------------------------
  {
    id: "providers.guided",
    section: "providers",
    tab: null,
    label: "Guided provider setup",
    description: "Connect a service step by step, with a check at the end.",
    keywords: ["setup", "wizard", "connect", "onboarding", "first run"],
    target: null,
  },
  {
    id: "providers.keys",
    section: "providers",
    tab: null,
    label: "API keys and credentials",
    description: "Add, replace, test or remove the keys Sayu uses.",
    keywords: ["api key", "secret", "credential", "token", "keyring", "livekit", "cartesia", "openai", "remove"],
    target: null,
  },

  // --- Permissions ---------------------------------------------------------
  {
    id: "permissions.folder",
    section: "permissions",
    tab: null,
    label: "Music folder",
    description: "The one folder Sayu may read music from.",
    keywords: ["music", "folder", "library", "files", "choose", "revoke", "access"],
    target: "permissions.library",
  },
  {
    id: "permissions.playback",
    section: "permissions",
    tab: null,
    label: "Let Sayu play from the folder",
    description: "Whether she may open tracks from the folder you chose.",
    keywords: ["music", "play", "media", "allow", "permission"],
    target: "permissions.playback",
  },
  {
    id: "permissions.subfolders",
    section: "permissions",
    tab: null,
    label: "Look inside subfolders",
    description: "Whether a chosen folder includes the folders inside it.",
    keywords: ["music", "recursive", "subfolder", "nested"],
    target: "permissions.recursive",
  },

  // --- Wake ----------------------------------------------------------------
  {
    id: "wake.enabled",
    section: "wake",
    tab: null,
    label: "Wake phrase listening",
    description: "Whether Sayu hears her wake phrase while the runtime is running.",
    keywords: ["wake word", "microphone", "listen", "always on", "hotword"],
    target: "wake.enabled",
  },
  {
    id: "wake.microphone",
    section: "wake",
    tab: null,
    label: "Microphone",
    description: "Which input device wake detection listens to.",
    keywords: ["input", "device", "mic", "microphone", "audio"],
    target: "wake.microphone",
  },
  {
    id: "wake.threshold",
    section: "wake",
    tab: null,
    label: "Detection threshold",
    description: "How sensitive the wake detector is.",
    keywords: ["sensitivity", "false wake", "threshold", "miss"],
    target: "wake.threshold",
  },
  {
    id: "wake.idle",
    section: "wake",
    tab: null,
    label: "Return to sleep after",
    description: "How long Sayu stays present after a conversation ends.",
    keywords: ["idle", "timeout", "sleep", "stay", "minute"],
    target: "wake.idleTimeout",
  },
  {
    id: "wake.greeting",
    section: "wake",
    tab: null,
    label: "Greeting",
    description: "Whether Sayu greets you when a session starts.",
    keywords: ["greeting", "hello", "start", "one shot", "silent"],
    target: "wake.greeting",
  },
  {
    id: "wake.autostart",
    section: "wake",
    tab: null,
    label: "Start Sayu when I sign in",
    description: "Register Sayu to start with Windows, or remove that entry.",
    keywords: ["autostart", "login", "startup", "boot", "windows"],
    target: "wake.autostart",
  },

  // --- Browser -------------------------------------------------------------
  {
    id: "browser.engine",
    section: "browser",
    tab: null,
    label: "Personal browser engine",
    description: "Which browser Sayu drives for her own pages.",
    keywords: ["chromium", "brave", "engine", "browser", "pages", "playwright"],
    target: "browser.engine",
  },

  // --- Diagnostics ---------------------------------------------------------
  {
    id: "diagnostics.worker",
    section: "diagnostics",
    tab: null,
    label: "Voice worker",
    description: "Whether the Python process is running and registered.",
    keywords: ["worker", "process", "python", "registered", "health", "status"],
    target: null,
  },
  {
    id: "diagnostics.source",
    section: "diagnostics",
    tab: null,
    label: "Configuration source",
    description: "Whether the saved configuration or agent/.env is in charge.",
    keywords: ["config", "source", "env", "saved", "environment"],
    target: null,
  },
  {
    id: "diagnostics.checks",
    section: "diagnostics",
    tab: null,
    label: "Active configuration checks",
    description: "The agent's own rules, run against the profile as it would start.",
    keywords: ["validation", "error", "blocking", "checks", "rules"],
    target: null,
  },

  // --- Appearance (not redesigned, but still findable) ---------------------
  {
    id: "appearance.theme",
    section: "appearance",
    tab: null,
    label: "Colour mode and palette",
    description: "Light or dark, the accent colour, and Sayu's own colours.",
    keywords: ["theme", "dark", "light", "accent", "palette", "colour", "color"],
    target: null,
  },

  // --- About ---------------------------------------------------------------
  {
    id: "about.identity",
    section: "about",
    tab: null,
    label: "About Sayu",
    description: "Who made Sayu, the version, and the licence.",
    keywords: ["version", "author", "licence", "license", "copyright"],
    target: null,
  },
];

export type SettingsMatch = SettingsEntry & {
  /** The section's own label, for the result's category line. */
  sectionLabel: string;
};

/**
 * Rank and filter the index.
 *
 * Three tiers, in the order people search: the label starts with what was
 * typed, the label contains it, and then anything in the description or
 * keywords. Results keep the rail's own order inside a tier, so the list is
 * stable between keystrokes rather than reshuffling under the pointer.
 */
export function searchSettings(query: string): SettingsMatch[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [];

  const withSection = ENTRIES.map((entry) => ({
    ...entry,
    sectionLabel: SETTINGS_SECTIONS.find((section) => section.id === entry.section)?.label ?? "",
  }));

  const rank = (entry: SettingsEntry): number => {
    const label = entry.label.toLowerCase();
    if (label.startsWith(needle)) return 0;
    if (label.includes(needle)) return 1;
    if (entry.keywords.some((word) => word.includes(needle))) return 2;
    if (entry.description.toLowerCase().includes(needle)) return 3;
    const section = SETTINGS_SECTIONS.find((candidate) => candidate.id === entry.section);
    if (section && (section.label.toLowerCase().includes(needle) ||
      section.keywords.some((word) => word.includes(needle)))) {
      return 4;
    }
    return -1;
  };

  return withSection
    .map((entry, index) => ({ entry, index, score: rank(entry) }))
    .filter((row) => row.score >= 0)
    .sort((left, right) => left.score - right.score || left.index - right.index)
    .slice(0, 12)
    .map((row) => row.entry);
}
