import { useCallback, useEffect, useMemo, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";

import { Hint } from "../../../components/ui/hint";
import { setCredential, testProviderCredential, type ProbeOutcome } from "../../../features/settings/aiConfigClient";
import type { CatalogProvider, ProviderCatalog } from "../../../features/settings/aiConfigTypes";
import { useNotify } from "../../../features/toast/useNotify";
import { CredentialFields, type CredentialFieldSlot } from "../components/CredentialFields";
import { ProviderBadge } from "./ProviderBadge";
import {
  describePurpose,
  monogram,
  providerCondition,
  setupHost,
  slotCount,
  type ProviderCredentialStatus,
} from "./providerSetup";

/**
 * One provider, explained and connected, in four steps.
 *
 * ## Why a flow rather than a form
 *
 * The directory lists every provider at once, which is right when you know what
 * you are looking for and hostile when you have just been handed a key and a
 * link. A guided path answers one question per screen — which service, which
 * values, whether it works, what is left — and never asks about a provider the
 * profile does not use. That is the whole of it: a form is not made easier by
 * adding a progress bar, only by not asking everything simultaneously.
 *
 * ## What it does not do
 *
 * It does not pretend. Saving is one verb and testing is another, and a key that
 * was written to the keyring says "Stored" — never "Valid" — until a provider
 * has actually accepted it. A provider with no cheap authenticated request says
 * so on the verify screen rather than showing a green tick for nothing.
 */
export type GuidedSetupProps = {
  catalog: ProviderCatalog;
  statuses: Record<string, ProviderCredentialStatus>;
  /** Open straight onto this provider's credential step. */
  initialProviderId: string | null;
  onRefresh: () => Promise<void>;
  onClose: () => void;
};

type Step = "provider" | "credentials" | "verify" | "done";

const STEP_ORDER: Array<{ id: Step; label: string }> = [
  { id: "provider", label: "Provider" },
  { id: "credentials", label: "Credential" },
  { id: "verify", label: "Check" },
  { id: "done", label: "Done" },
];

export function GuidedSetup({ catalog, statuses, initialProviderId, onRefresh, onClose }: GuidedSetupProps) {
  const notify = useNotify();
  const initial = useMemo(
    () => catalog.providers.find((provider) => provider.id === initialProviderId) ?? null,
    [catalog.providers, initialProviderId],
  );
  const [provider, setProvider] = useState<CatalogProvider | null>(initial);
  const [step, setStep] = useState<Step>(initial ? "credentials" : "provider");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ProbeOutcome | null>(null);
  const [probing, setProbing] = useState(false);

  const condition = provider ? providerCondition(provider, statuses[provider.id]) : null;
  const counts = provider ? slotCount(provider, statuses[provider.id]) : { done: 0, total: 0 };

  const slots: CredentialFieldSlot[] = useMemo(() => {
    if (!provider) return [];
    const status = statuses[provider.id];
    return provider.keySlots.map((slot) => ({
      env: slot.env,
      label: slot.label,
      kind: slot.kind,
      help: slot.help || undefined,
      stored: Boolean(status?.slots[slot.env]?.present),
      storedLast4: status?.slots[slot.env]?.last4 ?? null,
      inEnv: false,
    }));
  }, [provider, statuses]);

  /** Write every value that was typed, then re-read what the worker can see. */
  const store = useCallback(
    async (values: Record<string, string>) => {
      if (!provider) return;
      setBusy(true);
      setError(null);
      try {
        // Sequential rather than parallel: three keyring writes at once is three
        // prompts to the OS store on a machine that asks, and the failure of the
        // second would leave the user unsure whether the third landed.
        for (const [env, secret] of Object.entries(values)) {
          await setCredential(provider.id, secret, env);
        }
        await onRefresh();
        setOutcome(null);
        setStep(provider.probe ? "verify" : "done");
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "That value could not be stored.");
      } finally {
        setBusy(false);
      }
    },
    [provider, onRefresh],
  );

  /**
   * The check runs on arrival at the verify step, once.
   *
   * This is what makes the step a step rather than a button with a promise
   * attached: the user pressed Continue expecting the key to be checked. It is
   * still an explicit network request to the provider they just configured with
   * the key they just gave it, so it is the least surprising moment for one.
   */
  const runProbe = useCallback(async () => {
    if (!provider?.probe) return;
    setProbing(true);
    setError(null);
    try {
      setOutcome(await testProviderCredential(provider.id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The check could not be run.");
    } finally {
      setProbing(false);
    }
  }, [provider]);

  useEffect(() => {
    if (step !== "verify" || !provider?.probe) return;
    void runProbe();
  }, [step, provider, runProbe]);

  const pick = (next: CatalogProvider) => {
    setProvider(next);
    setOutcome(null);
    setError(null);
    setStep(next.requiresKey ? "credentials" : "done");
  };

  const stepIndex = STEP_ORDER.findIndex((entry) => entry.id === step);

  return (
    <div className="guided">
      <header className="guided__head">
        <div className="guided__heading">
          <p className="eyebrow">Guided setup</p>
          <h1>{provider ? provider.label : "Connect a provider"}</h1>
          <p className="guided__sub">
            {provider
              ? describePurpose(provider)
              : "Choose the service you want to connect. Sayu only asks for the ones your profile uses."}
          </p>
        </div>
        <button type="button" className="settings-quiet guided__close" onClick={onClose}>
          Close
        </button>
      </header>

      <ol className="guided__steps" aria-label="Setup progress">
        {STEP_ORDER.map((entry, index) => (
          <li
            key={entry.id}
            data-state={index < stepIndex ? "done" : index === stepIndex ? "current" : "todo"}
            aria-current={index === stepIndex ? "step" : undefined}
          >
            <span className="guided__step-dot" aria-hidden="true">
              {index < stepIndex ? "✓" : index + 1}
            </span>
            <span>{entry.label}</span>
          </li>
        ))}
      </ol>

      <div className="guided__body">
        {step === "provider" && (
          <ProviderPicker
            catalog={catalog}
            statuses={statuses}
            onPick={pick}
            onClose={onClose}
          />
        )}

        {step === "credentials" && provider && (
          <section className="guided__section">
            <div className="guided__section-head">
              <h2>Enter the credential</h2>
              <ProviderBadge
                condition={condition ?? "unchecked"}
                detail={counts.total > 1 ? `${counts.done} of ${counts.total} set` : undefined}
              />
            </div>
            <p className="guided__note">
              {counts.total > 1
                ? `${provider.label} needs ${counts.total} values. Fill in the ones you have — a stored value can be kept as it is.`
                : `Paste the key for ${provider.label}. It goes straight into your system credential store.`}
            </p>

            {setupHost(provider) && (
              <p className="guided__where">
                Create or find it at{" "}
                <button
                  type="button"
                  className="guided__link"
                  onClick={() => {
                    void openUrl(provider.setupUrl).catch(() => {
                      notify({ tone: "error", message: "Could not open the browser." });
                    });
                  }}
                >
                  {setupHost(provider)}
                </button>
                .
              </p>
            )}

            <CredentialFields
              slots={slots}
              onSubmit={store}
              submitLabel="Store and continue"
              busy={busy}
              error={error}
              onCancel={() => (provider ? setStep("provider") : onClose())}
              cancelLabel="Back"
            />
          </section>
        )}

        {step === "verify" && provider && (
          <section className="guided__section">
            <div className="guided__section-head">
              <h2>{provider.probe ? "Check the connection" : "No check available"}</h2>
            </div>

            {provider.probe ? (
              <>
                <p className="guided__note">
                  Sayu made one authenticated request to {provider.label} using the stored values. This is the only
                  thing that can tell a key that is *stored* from a key that *works*.
                </p>
                <div className="guided__verify" data-state={probing ? "pending" : outcome?.verdict ?? "unknown"}>
                  <span className="guided__verify-mark" aria-hidden="true">
                    {probing ? "…" : outcome?.verdict === "valid" ? "✓" : outcome ? "!" : "·"}
                  </span>
                  <div className="guided__verify-copy">
                    <strong>{probing ? `Checking with ${provider.label}…` : verdictTitle(outcome)}</strong>
                    <span>{probing ? "One request, a few seconds at most." : verdictDetail(outcome)}</span>
                  </div>
                  {!probing && (
                    <button type="button" className="settings-secondary" onClick={() => void runProbe()}>
                      Test again
                    </button>
                  )}
                </div>
              </>
            ) : (
              <p className="guided__note">
                {provider.label} has no cheap authenticated request, so its values can be stored but not checked
                from here. Sayu will report it the first time it is used.
              </p>
            )}

            {error && (
              <p className="settings-inline-error" role="alert">
                {error}
              </p>
            )}

            <div className="guided__actions">
              <button
                type="button"
                className="settings-primary"
                onClick={() => setStep("done")}
                disabled={probing}
              >
                Continue
              </button>
              <button type="button" className="settings-secondary" onClick={() => setStep("credentials")}>
                Back
              </button>
              {provider.probe && outcome?.verdict !== "valid" && (
                <button type="button" className="settings-quiet" onClick={() => setStep("done")}>
                  Skip for now
                </button>
              )}
            </div>
          </section>
        )}

        {step === "done" && provider && (
          <section className="guided__section">
            <div className="guided__success">
              <span className="guided__success-mark" aria-hidden="true">
                ✓
              </span>
              <div>
                <h2>{condition === "ready" || condition === "local" ? "That's set up" : "Saved"}</h2>
                <p>
                  {condition === "ready" || condition === "local"
                    ? `${provider.label} has everything Sayu needs. ${
                        outcome?.verdict === "valid"
                          ? "The provider accepted the credential."
                          : outcome
                            ? verdictDetail(outcome)
                            : "It has not been checked against the provider yet."
                      }`
                    : `Some values for ${provider.label} are still missing, so it is not usable yet.`}
                </p>
              </div>
            </div>

            {slots.length > 0 && (
              <ul className="guided__summary">
                {slots.map((slot) => (
                  <li key={slot.env} data-done={slot.stored}>
                    <span className="guided__summary-mark" aria-hidden="true" />
                    <span>{slot.label}</span>
                    <span className="guided__summary-state">
                      {slot.stored
                        ? slot.storedLast4
                          ? `Stored ····${slot.storedLast4}`
                          : "Stored"
                        : "Not set"}
                    </span>
                  </li>
                ))}
              </ul>
            )}

            <RemainingWork catalog={catalog} statuses={statuses} except={provider.id} onPick={pick} />

            <div className="guided__actions">
              <button type="button" className="settings-primary" onClick={onClose}>
                Done
              </button>
              <button
                type="button"
                className="settings-secondary"
                onClick={() => {
                  setProvider(null);
                  setOutcome(null);
                  setStep("provider");
                }}
              >
                Set up another
              </button>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------------- */

function ProviderPicker({
  catalog,
  statuses,
  onPick,
  onClose,
}: {
  catalog: ProviderCatalog;
  statuses: Record<string, ProviderCredentialStatus>;
  onPick: (provider: CatalogProvider) => void;
  onClose: () => void;
}) {
  const sorted = useMemo(() => {
    const weight = (condition: ReturnType<typeof providerCondition>) =>
      condition === "needed" || condition === "partial" ? 0 : condition === "unavailable" ? 1 : 2;
    return [...catalog.providers].sort(
      (left, right) =>
        weight(providerCondition(left, statuses[left.id])) -
        weight(providerCondition(right, statuses[right.id])),
    );
  }, [catalog.providers, statuses]);

  return (
    <section className="guided__section">
      <div className="guided__section-head">
        <h2>What do you want to connect?</h2>
        <Hint label="Why only some providers">
          Every provider the catalog knows about is listed. The ones Sayu needs for the active profile come first;
          the rest are here because you may want to switch to them later.
        </Hint>
      </div>

      <ul className="provider-picker">
        {sorted.map((provider) => {
          const condition = providerCondition(provider, statuses[provider.id]);
          const counts = slotCount(provider, statuses[provider.id]);
          return (
            <li key={provider.id}>
              <button type="button" className="provider-option" onClick={() => onPick(provider)}>
                <span className="provider-option__mark" aria-hidden="true">
                  {monogram(provider)}
                </span>
                <span className="provider-option__copy">
                  <span className="provider-option__name">{provider.label}</span>
                  <span className="provider-option__purpose">{describePurpose(provider)}</span>
                </span>
                <ProviderBadge
                  condition={condition}
                  detail={condition === "partial" && counts.total > 1 ? `${counts.done} of ${counts.total}` : undefined}
                />
                <span className="provider-option__chevron" aria-hidden="true">
                  →
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      <div className="guided__actions">
        <button type="button" className="settings-secondary" onClick={onClose}>
          Cancel
        </button>
      </div>
    </section>
  );
}

/**
 * What is still unconfigured, after this one.
 *
 * A finish screen that says only "done" leaves the user to discover the second
 * missing key at the moment it blocks a conversation. Naming the rest here is
 * the difference between an onboarding step and a checklist somebody can work
 * through in one sitting.
 */
function RemainingWork({
  catalog,
  statuses,
  except,
  onPick,
}: {
  catalog: ProviderCatalog;
  statuses: Record<string, ProviderCredentialStatus>;
  except: string;
  onPick: (provider: CatalogProvider) => void;
}) {
  const remaining = catalog.providers.filter(
    (provider) =>
      provider.id !== except &&
      provider.requiresKey &&
      providerCondition(provider, statuses[provider.id]) !== "ready",
  );

  if (remaining.length === 0) {
    return <p className="guided__note">Every provider in this profile is connected.</p>;
  }

  return (
    <div className="guided__remaining">
      <h3>Still unconnected</h3>
      <ul>
        {remaining.map((provider) => (
          <li key={provider.id}>
            <button type="button" className="guided__remaining-row" onClick={() => onPick(provider)}>
              <span>{provider.label}</span>
              <span>{describePurpose(provider)}</span>
              <span aria-hidden="true">→</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ------------------------------------------------------------------------- */

function verdictTitle(outcome: ProbeOutcome | null): string {
  if (!outcome) return "No answer yet";
  switch (outcome.verdict) {
    case "valid":
      return "The provider accepted it";
    case "rejected":
      return "The provider rejected it";
    case "no_secret":
      return "No credential to check";
    case "no_probe":
      return "This provider cannot be checked";
    default:
      return "Could not tell";
  }
}

function verdictDetail(outcome: ProbeOutcome | null): string {
  if (!outcome) return "Run the check to see whether the key works.";
  const base = {
    valid: "The key is stored and the provider answered with success.",
    rejected: "The key is stored but the provider refused it. It may be wrong, revoked or expired.",
    inconclusive: "The provider could not be asked, or answered something that says nothing about the key.",
    no_secret: "Nothing is stored for this provider yet.",
    no_probe: "No cheap authenticated request is known for this provider.",
  }[outcome.verdict];
  const extra = [
    outcome.detail,
    outcome.latencyMs !== undefined ? `${outcome.latencyMs} ms` : null,
    outcome.status !== undefined ? `HTTP ${outcome.status}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return extra ? `${base} ${extra}` : base;
}
