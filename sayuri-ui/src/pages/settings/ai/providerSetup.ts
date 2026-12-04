import type { Capability, CatalogProvider } from "../../../features/settings/aiConfigTypes";

/**
 * The provider vocabulary the setup screens share.
 *
 * Providers is the one settings section with two audiences: the directory, for
 * somebody checking what is configured, and the guided flow, for somebody who
 * has just been handed a key. Both need the same four answers — what this
 * provider is *for*, whether it can be used, how much of it is stored, and
 * whether it is testable — and two implementations of those would disagree
 * within a release.
 */

/** What the UI knows about one provider's credential material, per variable. */
export type ProviderCredentialStatus = {
  /** `unavailable` is the OS credential store itself, not a missing key. */
  kind: "loading" | "unavailable" | "local" | "ready";
  /** By environment variable name. Absent means no value. */
  slots: Record<string, { present: boolean; last4: string | null }>;
};

export type ProviderCondition = "ready" | "partial" | "needed" | "local" | "unchecked" | "unavailable";

/**
 * A provider's state, collapsed to the one word a card can show.
 *
 * `partial` is the case worth having: a provider needs every one of its values,
 * so two of LiveKit's three is not a credential that can connect. Reporting it
 * as either "Ready" or "Not set" is what made the original wizard silently
 * claim a third of LiveKit was a whole credential.
 */
export function providerCondition(
  provider: CatalogProvider,
  status: ProviderCredentialStatus | undefined,
): ProviderCondition {
  if (provider.local || !provider.requiresKey) return "local";
  if (!status || status.kind === "loading") return "unchecked";
  if (status.kind === "unavailable") return "unavailable";
  const present = provider.keyEnv.filter((env) => status.slots[env]?.present).length;
  if (present === 0) return "needed";
  return present === provider.keyEnv.length ? "ready" : "partial";
}

/** `2 of 3 set` — the count the card prints next to the word. */
export function slotCount(
  provider: CatalogProvider,
  status: ProviderCredentialStatus | undefined,
): { done: number; total: number } {
  const total = provider.requiresKey ? provider.keyEnv.length : 0;
  if (!status || status.kind !== "ready") return { done: 0, total };
  return {
    done: provider.keyEnv.filter((env) => status.slots[env]?.present).length,
    total,
  };
}

/** Whether every value is present, which is what the guided flow waits for. */
export function isProviderConfigured(
  provider: CatalogProvider,
  status: ProviderCredentialStatus | undefined,
): boolean {
  const condition = providerCondition(provider, status);
  return condition === "ready" || condition === "local";
}

const CAPABILITY_WORDS: Record<Capability, string> = {
  stt: "speech to text",
  llm: "thinking",
  tts: "speech",
  realtime: "live speech",
  vad: "turn detection",
  transport: "the voice room",
};

/**
 * What a provider does, in a person's words.
 *
 * Derived from the catalog's own capabilities rather than a hand-written table,
 * so adding a provider on the Python side cannot leave this screen claiming it
 * does something it does not.
 */
export function describePurpose(provider: CatalogProvider): string {
  if (provider.local) return "Runs on this device — nothing to configure.";
  if (provider.capabilities.length === 0) return "Used by this profile.";
  const words = provider.capabilities
    .map((capability) => CAPABILITY_WORDS[capability])
    .filter((word, index, all) => all.indexOf(word) === index);
  return `For ${joinWords(words)}.`;
}

function joinWords(words: string[]): string {
  if (words.length === 0) return "this profile";
  if (words.length === 1) return words[0];
  if (words.length === 2) return `${words[0]} and ${words[1]}`;
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** The provider's name as a mark, for a card that has no logo to draw. */
export function monogram(provider: CatalogProvider): string {
  const source = provider.label.trim();
  return source ? source.charAt(0).toUpperCase() : "?";
}

/**
 * Where to get a key, as something a person can read.
 *
 * `https://cartesia.ai/dashboard` is a URL; `cartesia.ai` is a place. The guided
 * flow puts the host in a sentence, so the scheme is stripped here rather than
 * at the call site.
 */
export function setupHost(provider: CatalogProvider): string | null {
  if (!provider.setupUrl) return null;
  return provider.setupUrl.replace(/^https?:\/\//, "").replace(/\/$/, "");
}
