import { useMemo, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";

import { Hint } from "../../components/ui/hint";
import {
  setCredential,
  type RequiredCredential,
} from "../../features/settings/aiConfigClient";
import {
  credentialSlots,
  describeRole,
  missingCredentials,
  slotProgress,
  type SetupState,
} from "../../features/settings/useSetupStatus";
import { useNotify } from "../../features/toast/useNotify";
import { CredentialFields } from "../settings/components/CredentialFields";
import { ProviderBadge } from "../settings/ai/ProviderBadge";

/**
 * What has to be true before Sayu can hear anything.
 *
 * ## Why this is a screen and not a dialog
 *
 * Everything on it is also a setting. If setup were a modal, the one thing a user
 * cannot do — reach the screen where a key is wrong — would be behind the thing
 * blocking them. So this is a section of the home space, and the sidebar keeps
 * working: Diagnostics, the Avatar Lab and Appearance are all reachable, and the
 * voice button is disabled rather than the app being frozen.
 *
 * ## Why it is a sequence rather than a list
 *
 * The list version showed every provider at once, each with its own fields open,
 * and the reported experience was that it read like a form to fill in rather than
 * a way to get started. A first run has one question at a time: what is needed,
 * then each missing provider, then what is left. Progress is a real count of
 * *values*, not of providers, because LiveKit's three values are three pieces of
 * work and calling them one was the original lie.
 *
 * ## What it still refuses to do
 *
 * It does not fake a check. Saving stores; the provider step links to the place
 * a key comes from; and the voice button stays disabled until the desktop layer
 * itself says the install is ready. The screen closing is the only completion
 * signal it gives, and it cannot close unless the same `ready` boolean that
 * gates the call button is true.
 */
export type SetupGateProps = {
  setup: SetupState;
  /** Opens the Providers settings page, which is the deeper version of this. */
  onOpenProviders: () => void;
  /** Opens Diagnostics, for a configuration that is wrong rather than absent. */
  onOpenDiagnostics: () => void;
};

export function SetupGate({ setup, onOpenProviders, onOpenDiagnostics }: SetupGateProps) {
  const { status, error, loading, refresh } = setup;
  const [stepIndex, setStepIndex] = useState(0);
  const [handled, setHandled] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const notify = useNotify();

  const missing = useMemo(() => missingCredentials(status), [status]);
  const queue = useMemo(() => missing.filter((provider) => !handled.has(provider.id)), [missing, handled]);

  if (loading && !status) {
    return (
      <div className="setup-gate setup-gate--plain">
        <p className="validation is-pending">Checking what Sayu needs…</p>
      </div>
    );
  }

  /**
   * The catalog could not be read.
   *
   * The gate does not open on an unanswered question, so voice stays off — but
   * this is a broken local install, not a user mistake, and it says so instead of
   * blaming them for keys they may well have entered correctly.
   */
  if (error && !status) {
    return (
      <div className="setup-gate">
        <header className="setup-gate__head">
          <p className="eyebrow">Setup</p>
          <h1>Sayu could not check its own setup</h1>
          <p className="setup-gate__sub">{error}</p>
          <p className="setup-gate__sub is-quiet">
            This is about the local install, not your keys. Diagnostics will say which piece is missing.
          </p>
        </header>
        <div className="setup-gate__actions">
          <button type="button" className="settings-primary" onClick={() => void refresh()}>
            Try again
          </button>
          <button type="button" className="settings-secondary" onClick={onOpenDiagnostics}>
            Open Diagnostics
          </button>
        </div>
      </div>
    );
  }

  if (!status) return null;

  if (status.ready) {
    return null;
  }

  const owed = missing.reduce((total, provider) => total + provider.missing.length, 0);
  const satisfiedCount = status.required.filter(
    (provider) => provider.local || provider.missing.length === 0,
  ).length;

  const store = async (provider: RequiredCredential, values: Record<string, string>) => {
    setBusy(true);
    setFieldError(null);
    try {
      for (const [env, secret] of Object.entries(values)) {
        await setCredential(provider.id, secret, env);
      }
      // The list is re-read rather than patched locally. A keyring write can
      // succeed while the worker still cannot see the value, and a gate that
      // believes its own optimism is worse than no gate.
      await refresh();
      notify({ tone: "success", title: "Saved", message: `${provider.label} credential stored.` });
      // The queue shrinks by one, so staying on the same index moves to the next
      // provider. Advancing explicitly would skip one.
      setHandled((existing) => new Set(existing).add(provider.id));
    } catch (cause) {
      setFieldError(cause instanceof Error ? cause.message : "That value could not be stored.");
    } finally {
      setBusy(false);
    }
  };

  const current = stepIndex === 0 ? null : queue[stepIndex - 1] ?? null;
  // Widened before the JSX so the click handler is not closing over a value that
  // TypeScript has to re-prove inside a callback.
  const currentUrl = current?.setupUrl ?? null;
  const totalSteps = queue.length + 1;
  const atReview = stepIndex > queue.length;
  const progress = totalSteps <= 1 ? 0 : Math.min(100, (Math.min(stepIndex, totalSteps) / totalSteps) * 100);

  return (
    <section className="setup-gate" aria-labelledby="setup-gate-title">
      <header className="setup-gate__head">
        <div className="setup-gate__head-top">
          <p className="eyebrow">First run</p>
          <span className="setup-gate__count">
            {satisfiedCount} of {status.required.length} ready
          </span>
        </div>
        <h1 id="setup-gate-title">
          {stepIndex === 0
            ? "Let's get Sayu listening"
            : atReview
              ? owed === 0
                ? "Everything is connected"
                : "A little setup is left"
              : current?.label}
        </h1>
        <p className="setup-gate__sub">
          {stepIndex === 0
            ? "Sayu needs a few keys before she can hold a conversation. Each one is stored in your system credential store — never in a file, and never shown back to you."
            : atReview
              ? "You can finish later from Settings → Providers. Nothing is lost by stopping here."
              : describeRole(current!)}
        </p>

        <div className="setup-gate__progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress)} aria-label="Setup progress">
          <span style={{ width: `${progress}%` }} />
        </div>
      </header>

      {status.blocking.length > 0 && (
        <div className="setup-gate__blocking">
          <div className="setup-gate__blocking-head">
            <h2>The configuration itself needs a change</h2>
            <Hint label="Why this is separate from missing keys">
              Missing keys are something you can paste. These are Sayu's own opinions about the selected models — a
              retired model, a stage that needs something it was not given.
            </Hint>
          </div>
          <ul>
            {status.blocking.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
          <button type="button" className="settings-secondary" onClick={onOpenDiagnostics}>
            Open Diagnostics
          </button>
        </div>
      )}

      {stepIndex === 0 && (
        <div className="setup-gate__body">
          <ul className="setup-gate__needs">
            {status.required.map((provider) => {
              const slots = credentialSlots(provider);
              const progressOf = slotProgress(slots);
              const done = provider.local || provider.missing.length === 0;
              return (
                <li key={provider.id} data-done={done}>
                  <span className="setup-gate__need-mark" aria-hidden="true">
                    {done ? "✓" : ""}
                  </span>
                  <span className="setup-gate__need-copy">
                    <span className="setup-gate__need-name">{provider.label}</span>
                    <span className="setup-gate__need-role">
                      {provider.local ? "Runs on this device — nothing to set up." : `${owedWord(provider)} · ${describeRole(provider)}`}
                    </span>
                  </span>
                  <ProviderBadge
                    condition={done ? (provider.local ? "local" : "ready") : "needed"}
                    detail={!done && progressOf.total > 1 ? progressOf.label : undefined}
                  />
                </li>
              );
            })}
          </ul>

          <p className="setup-gate__note">
            {owed === 0
              ? "Every value is stored. The screen closes itself in a moment."
              : `${owed} ${owed === 1 ? "value" : "values"} still to store. You can skip a provider and come back to it.`}
          </p>
        </div>
      )}

      {current && (
        <div className="setup-gate__body">
          <div className="setup-gate__provider-head">
            <div>
              <h2>{current.label}</h2>
              <p>{describeRole(current)}</p>
            </div>
            <ProviderBadge condition={current.missing.length === 0 ? "ready" : "needed"} />
          </div>

          {currentUrl && (
            <p className="setup-gate__note">
              Get a key at{" "}
              <button
                type="button"
                className="guided__link"
                onClick={() => {
                  if (currentUrl) {
                    void openUrl(currentUrl).catch(() => {
                      notify({ tone: "error", message: "Could not open the browser." });
                    });
                  }
                }}
              >
                {currentUrl.replace(/^https?:\/\//, "").replace(/\/$/, "")}
              </button>
              .
            </p>
          )}

          <CredentialFields
            key={current.id}
            slots={credentialSlots(current).map((slot) => ({
              env: slot.env,
              label: slot.label,
              kind: slot.kind,
              help: slot.help || undefined,
              stored: slot.stored,
              storedLast4: slot.storedLast4,
              inEnv: slot.inEnv,
            }))}
            submitLabel="Save and continue"
            busy={busy}
            error={fieldError}
            onSubmit={async (values) => {
              await store(current, values);
            }}
          />
        </div>
      )}

      {atReview && (
        <div className="setup-gate__body">
          <ul className="setup-gate__needs">
            {status.required.map((provider) => {
              const done = provider.local || provider.missing.length === 0;
              return (
                <li key={provider.id} data-done={done}>
                  <span className="setup-gate__need-mark" aria-hidden="true">
                    {done ? "✓" : ""}
                  </span>
                  <span className="setup-gate__need-copy">
                    <span className="setup-gate__need-name">{provider.label}</span>
                    <span className="setup-gate__need-role">
                      {done
                        ? "Ready."
                        : `${provider.missing.length} ${provider.missing.length === 1 ? "value" : "values"} still needed.`}
                    </span>
                  </span>
                  <ProviderBadge condition={done ? (provider.local ? "local" : "ready") : "needed"} />
                </li>
              );
            })}
          </ul>
          <p className="setup-gate__note">
            {owed === 0
              ? "That is everything. Sayu will be able to start a conversation."
              : "The call button stays disabled until every required value is stored. Nothing is hidden — Diagnostics names what is missing."}
          </p>
        </div>
      )}

      <footer className="setup-gate__footer">
        <div className="setup-gate__footer-left">
          {stepIndex > 0 && (
            <button type="button" className="settings-secondary" onClick={() => setStepIndex((index) => Math.max(0, index - 1))}>
              Back
            </button>
          )}
          {stepIndex > 0 && !atReview && current && (
            <button
              type="button"
              className="settings-quiet"
              onClick={() => setHandled((existing) => new Set(existing).add(current.id))}
            >
              Skip for now
            </button>
          )}
        </div>

        <div className="setup-gate__footer-right">
          <button type="button" className="settings-quiet" onClick={onOpenProviders}>
            All provider settings
          </button>
          {stepIndex === 0 && (
            <button
              type="button"
              className="settings-primary"
              onClick={() => setStepIndex(1)}
              disabled={queue.length === 0}
            >
              {queue.length === 0 ? "Nothing to do" : "Begin"}
            </button>
          )}
          {atReview && (
            <button type="button" className="settings-primary" onClick={onOpenProviders}>
              Finish in Settings
            </button>
          )}
          {loading && <span className="voice-spinner" style={{ width: 12, height: 12 }} />}
        </div>
      </footer>
    </section>
  );
}

function owedWord(provider: RequiredCredential): string {
  const progress = slotProgress(credentialSlots(provider));
  if (progress.total <= 1) return provider.missing.length > 0 ? "Needs a key" : "Ready";
  return progress.label;
}
