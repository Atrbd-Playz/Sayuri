import type { IconName } from "../home/types";

export type SettingsSection =
  | "appearance"
  | "browser"
  | "voice"
  | "models"
  | "providers"
  | "permissions"
  | "wake"
  | "diagnostics"
  | "about";

/**
 * A second level of navigation, for a section that is really several screens.
 *
 * Models is the reason this exists. Speech recognition, the language model, speech
 * synthesis and turn detection were four fields inside one scrolling column, which
 * meant a person hunting for the voice had to read past the transcription model and
 * the token cap to reach it. One tab per stage puts a stage, the model that serves
 * it and that model's settings in the same column.
 */
export type SettingsTab = {
  id: string;
  label: string;
  /** Shown as the `Hint` on the tab strip, not as text under the title. */
  help: string;
};

export type SettingsSectionDefinition = {
  id: SettingsSection;
  label: string;
  description: string;
  icon: IconName;
  group: SettingsGroup;
  /** Empty for a section that is a single screen. */
  tabs: SettingsTab[];
  /**
   * Words a person might type when hunting for this section.
   *
   * Search should match the *sentence in somebody's head*, not the label on the
   * screen: "microphone" is under Wake, "api key" is under Providers, and
   * neither word appears in the rail. These are appended to the label and
   * description when matching, and never drawn.
   */
  keywords: string[];
};

/**
 * The four shelves in the rail.
 *
 * The order is the one a new user needs: the companion (how she looks, sounds
 * and wakes), what she thinks with, what she is allowed to touch, then the
 * screens you visit when something is wrong. Grouping by *job* rather than by
 * subsystem is what stops "Providers" sitting between "Voice" and "Permissions"
 * with no rationale anybody can state.
 */
export type SettingsGroup = "Companion" | "Intelligence" | "Access" | "System";

export const SETTINGS_SECTIONS: SettingsSectionDefinition[] = [
  {
    id: "appearance",
    label: "Appearance",
    description: "Colour mode, type, and Sayu's presence",
    icon: "spark",
    group: "Companion",
    tabs: [],
    keywords: ["theme", "colour", "color", "dark", "light", "font", "typeface", "palette", "avatar", "bubble"],
  },
  {
    id: "voice",
    label: "Voice",
    description: "Which profile speaks, and how it behaves",
    icon: "waveform",
    group: "Companion",
    tabs: [],
    keywords: ["profile", "persona", "sound", "speech", "greeting", "interruption"],
  },
  {
    id: "browser",
    label: "Browser",
    description: "Which browser Sayu uses for her own pages",
    icon: "globe",
    group: "Companion",
    tabs: [],
    keywords: ["chromium", "brave", "engine", "web", "profile", "pages"],
  },
  {
    id: "models",
    label: "Models",
    description: "The speech stack, one stage at a time",
    icon: "tools",
    group: "Intelligence",
    tabs: [
      {
        id: "stt",
        label: "Speech to text",
        help: "The model that turns what you say into text for the language model.",
      },
      {
        id: "llm",
        label: "Language",
        help: "The model that decides what Sayu says, and how hard it thinks first.",
      },
      {
        id: "tts",
        label: "Speech",
        help: "The model that speaks the reply, its voice, and how fast.",
      },
      {
        id: "vad",
        label: "Turn detection",
        help: "How Sayu decides you have finished speaking, and what interrupts her.",
      },
    ],
    keywords: [
      "model",
      "transcription",
      "language model",
      "system prompt",
      "voice",
      "temperature",
      "token",
      "interruption",
      "barge in",
      "turn detection",
      "vad",
      "ollama",
    ],
  },
  {
    id: "providers",
    label: "Providers",
    description: "API keys and the services Sayu speaks through",
    icon: "check",
    group: "Intelligence",
    tabs: [],
    keywords: [
      "api key",
      "credential",
      "secret",
      "token",
      "livekit",
      "cartesia",
      "openai",
      "google",
      "setup",
      "connect",
      "keyring",
    ],
  },
  {
    id: "permissions",
    label: "Permissions",
    description: "What Sayu is allowed to reach",
    icon: "shield",
    group: "Access",
    tabs: [],
    keywords: ["music", "folder", "library", "files", "access", "privacy", "allow", "revoke"],
  },
  {
    id: "wake",
    label: "Wake & lifecycle",
    description: "When Sayu listens, and how long she stays",
    icon: "waveform",
    group: "Access",
    tabs: [],
    keywords: [
      "wake word",
      "microphone",
      "input device",
      "threshold",
      "phrases",
      "idle timeout",
      "sleep",
      "autostart",
      "start with windows",
      "greeting",
    ],
  },
  {
    id: "diagnostics",
    label: "Diagnostics",
    description: "What each model can do, and whether it is reachable",
    icon: "clock",
    group: "System",
    tabs: [],
    keywords: ["health", "worker", "status", "log", "check", "capability", "registered", "trouble"],
  },
  {
    id: "about",
    label: "About Sayu",
    description: "Who made Sayu, and what it is",
    icon: "info",
    group: "System",
    tabs: [],
    keywords: ["version", "author", "licence", "license", "copyright", "credits"],
  },
];

/** Sections in display order, grouped. */
export function groupedSections(): { group: string; sections: SettingsSectionDefinition[] }[] {
  const groups: { group: string; sections: SettingsSectionDefinition[] }[] = [];
  for (const section of SETTINGS_SECTIONS) {
    const existing = groups.find((entry) => entry.group === section.group);
    if (existing) existing.sections.push(section);
    else groups.push({ group: section.group, sections: [section] });
  }
  return groups;
}

export function findSection(id: SettingsSection): SettingsSectionDefinition | undefined {
  return SETTINGS_SECTIONS.find((entry) => entry.id === id);
}

/** Where the dialog currently is: a section, and a tab within it if it has any. */
export type SettingsRoute = {
  section: SettingsSection;
  tab: string | null;
};

/**
 * Normalise a route, so a section that has just been given tabs cannot be shown
 * with none of them selected.
 *
 * The tab is `null` for a section without sub-tabs, and always resolves to one of
 * a section's own tabs otherwise. That is why a caller cannot hand the dialog a
 * tab id that section does not have — which is the only real risk here, since the
 * tab lives in component state while the section lives in the parent's.
 *
 * A section id from an older saved route is also normalised rather than trusted:
 * the diagnostics screen and the provider screen were once the same section, so
 * a stale id is a route that renders nothing.
 */
export function normaliseRoute(section: SettingsSection, tab: string | null): SettingsRoute {
  const definition = findSection(section);
  if (!definition) return { section: "voice", tab: null };
  if (definition.tabs.length === 0) return { section, tab: null };
  const match = definition.tabs.find((entry) => entry.id === tab) ?? definition.tabs[0];
  return { section, tab: match.id };
}
