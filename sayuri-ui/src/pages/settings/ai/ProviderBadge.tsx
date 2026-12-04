import type { ProviderCondition } from "./providerSetup";

/**
 * The provider status pill.
 *
 * One component for the four screens that show a provider — the directory, the
 * guided flow, the setup gate and the diagnostics list — so "Ready" looks like
 * Ready everywhere and the tone is decided once. Colour is never the only
 * carrier: every pill says its state in words
 * (`WCAG 1.4.1`), and the dot is decoration on top of that.
 */
const COPY: Record<ProviderCondition, { label: string; tone: "ok" | "warn" | "bad" | "quiet" | "info" }> = {
  ready: { label: "Ready", tone: "ok" },
  partial: { label: "Incomplete", tone: "warn" },
  needed: { label: "Not set", tone: "warn" },
  local: { label: "On this device", tone: "info" },
  unchecked: { label: "Checking", tone: "quiet" },
  unavailable: { label: "Store unavailable", tone: "bad" },
};

export function ProviderBadge({
  condition,
  detail,
}: {
  condition: ProviderCondition;
  /** A count or verdict that replaces the default word, e.g. `2 of 3 set`. */
  detail?: string;
}) {
  const { label, tone } = COPY[condition];
  return (
    <span className="provider-badge" data-tone={tone}>
      <span className="provider-badge__dot" aria-hidden="true" />
      {detail ?? label}
    </span>
  );
}
