import { useCallback, useEffect, useMemo, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";

import { Icon } from "../../home/components/Icon";
import { Hint } from "../../../components/ui/hint";
import {
  deleteCredential,
  getCredentialStatus,
  testProviderCredential,
  type ProbeOutcome,
} from "../../../features/settings/aiConfigClient";
import type { CatalogProvider, ProviderCatalog } from "../../../features/settings/aiConfigTypes";
import { useNotify } from "../../../features/toast/useNotify";
import { SettingsPageHeader } from "../components/SettingsPageHeader";
import { GuidedSetup } from "./GuidedSetup";
import { ProviderBadge } from "./ProviderBadge";
import {
  describePurpose,
  isProviderConfigured,
  monogram,
  providerCondition,
  setupHost,
  slotCount,
  type ProviderCredentialStatus,
} from "./providerSetup";

type ProvidersPageProps = {
  catalog: ProviderCatalog;
  isEnvironmentBacked: boolean;
};

/**
 * Provider credentials.
 *
 * ## Two doors, one room
 *
 * The directory answers "what is configured" for somebody who already knows
 * their way around; **Guided setup** answers "how do I connect this" for
 * everybody else. Both write through the same three commands, and the directory
 * is what the guided flow returns to — so there is no second source of truth
 * about whether a provider is ready.
 *
 * ## What the contract still refuses to do
 *
 * A secret can be written or deleted and its *presence* can be read. There is
 * deliberately no command that reads one back, so there is no code path here
 * that could display one. The row states the last four characters of what is
 * stored, which is enough to tell two keys apart and not enough to be a key.
 */
export function ProvidersPage({ catalog, isEnvironmentBacked }: ProvidersPageProps) {
  const [statuses, setStatuses] = useState<Record<string, ProviderCredentialStatus>>({});
  const [removing, setRemoving] = useState<string | null>(null);
  const [probing, setProbing] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, ProbeOutcome>>({});
  const [guided, setGuided] = useState<{ providerId: string | null } | null>(null);
  const notify = useNotify();

  const refresh = useCallback(async () => {
    const entries = await Promise.all(
      catalog.providers.map(async (provider): Promise<[string, ProviderCredentialStatus]> => {
        if (!provider.requiresKey) return [provider.id, { kind: "local", slots: {} }];
        try {
          // One read per variable. A provider with three values is asked about
          // each separately, which is the only way to tell "all three are stored"
          // from "one is, and it is the wrong one".
          const pairs = await Promise.all(
            provider.keySlots.map(async (slot): Promise<[string, { present: boolean; last4: string | null }]> => {
              const status = await getCredentialStatus(provider.id, slot.env);
              return [slot.env, { present: status.present, last4: status.last4 }];
            }),
          );
          return [provider.id, { kind: "ready", slots: Object.fromEntries(pairs) }];
        } catch {
          return [provider.id, { kind: "unavailable", slots: {} }];
        }
      }),
    );
    setStatuses(Object.fromEntries(entries));
  }, [catalog]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const removeSlot = async (provider: CatalogProvider, env: string, label: string) => {
    setRemoving(`${provider.id}:${env}`);
    try {
      await deleteCredential(provider.id, env);
      notify({ tone: "success", message: `${label} removed.` });
      // A probe verdict was about the credential as a whole. Once one part is
      // gone the verdict describes something that no longer exists.
      setResults((current) => {
        const { [provider.id]: _gone, ...rest } = current;
        return rest;
      });
      await refresh();
    } catch (cause) {
      notify({
        tone: "error",
        message: cause instanceof Error ? cause.message : "Could not remove the value.",
      });
    } finally {
      setRemoving(null);
    }
  };

  /**
   * One authenticated request, to tell "stored" from "works".
   *
   * Stored comes from the OS keyring and says nothing about validity, which is
   * why this exists and why the badge never claims validity on its own.
   */
  const test = async (providerId: string) => {
    setProbing(providerId);
    try {
      // Awaited before the state update: an `await` inside a state updater would
      // make the updater a coroutine, and React calls it more than once.
      const outcome = await testProviderCredential(providerId);
      setResults((current) => ({ ...current, [providerId]: outcome }));
    } catch (cause) {
      notify({
        tone: "error",
        message: cause instanceof Error ? cause.message : "Could not run the check.",
      });
    } finally {
      setProbing(null);
    }
  };

  const summary = useMemo(() => {
    const withKeys = catalog.providers.filter((provider) => provider.requiresKey);
    const ready = withKeys.filter((provider) =>
      isProviderConfigured(provider, statuses[provider.id]),
    ).length;
    return { ready, total: withKeys.length };
  }, [catalog.providers, statuses]);

  if (guided) {
    return (
      <div className="settings-page settings-page--wide">
        <GuidedSetup
          catalog={catalog}
          statuses={statuses}
          initialProviderId={guided.providerId}
          onRefresh={refresh}
          onClose={() => setGuided(null)}
        />
      </div>
    );
  }

  return (
    <div className="settings-page settings-page--wide">
      <SettingsPageHeader
        section="providers"
        actions={
          <button type="button" className="settings-primary" onClick={() => setGuided({ providerId: null })}>
            Guided setup
          </button>
        }
      />

      <section className="provider-overview">
        <div className="provider-overview__stat">
          <span className="provider-overview__value">
            {summary.ready}
            <span className="provider-overview__of">/{summary.total}</span>
          </span>
          <span className="provider-overview__label">providers ready</span>
        </div>
        <div className="provider-overview__meter" aria-hidden="true">
          <span
            style={{ width: `${summary.total === 0 ? 0 : (summary.ready / summary.total) * 100}%` }}
          />
        </div>
        <p className="provider-overview__note">
          Keys live in your operating system's credential store. Sayu never writes one to a file and never shows one
          back.
        </p>
      </section>

      {isEnvironmentBacked && (
        <p className="notice">
          Keys set in <code>agent/.env</code> still apply. A key stored here is handed to the worker when it starts,
          and takes over from <code>agent/.env</code> for that provider. Restart the worker after changing a key.
        </p>
      )}

      <ul className="provider-list">
        {catalog.providers.map((provider) => {
          const status = statuses[provider.id];
          const condition = providerCondition(provider, status);
          const counts = slotCount(provider, status);
          const result = results[provider.id];
          return (
            <li className="provider-row" key={provider.id} data-condition={condition}>
              <span className="provider-row__mark" aria-hidden="true">
                {monogram(provider)}
              </span>

              <div className="provider-row__body">
                <div className="provider-row__title">
                  <h2>{provider.label}</h2>
                  <ProviderBadge
                    condition={condition}
                    detail={
                      condition === "partial" && counts.total > 1
                        ? `${counts.done} of ${counts.total} set`
                        : undefined
                    }
                  />
                </div>
                <p className="provider-row__purpose">{describePurpose(provider)}</p>
                {provider.notes && <p className="provider-row__notes">{provider.notes}</p>}

                {counts.total > 1 && condition !== "needed" && (
                  <ul className="provider-row__ticks" aria-label={`${provider.label} values`}>
                    {provider.keySlots.map((slot) => (
                      <li key={slot.env} data-done={Boolean(status?.slots[slot.env]?.present)}>
                        <span aria-hidden="true" />
                        {slot.label}
                      </li>
                    ))}
                  </ul>
                )}

                {result && <ProbeResult outcome={result} />}

                {provider.requiresKey && counts.done > 0 && (
                  <details className="provider-values">
                    <summary>Manage stored values</summary>
                    <ul>
                      {provider.keySlots.map((slot) => {
                        const present = Boolean(status?.slots[slot.env]?.present);
                        const last4 = status?.slots[slot.env]?.last4;
                        return (
                          <li key={slot.env}>
                            <span>{slot.label}</span>
                            <span className="provider-values__state">
                              {present ? (last4 ? `Set, ending in ${last4}` : "Set") : "Not set"}
                            </span>
                            {present && (
                              <button
                                type="button"
                                className="provider-values__remove"
                                disabled={removing === `${provider.id}:${slot.env}`}
                                onClick={() => void removeSlot(provider, slot.env, slot.label)}
                              >
                                {removing === `${provider.id}:${slot.env}` ? "Removing…" : "Remove"}
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </details>
                )}
              </div>

              <div className="provider-row__actions">
                {provider.requiresKey ? (
                  <button
                    type="button"
                    className="settings-secondary"
                    onClick={() => setGuided({ providerId: provider.id })}
                    disabled={condition === "unavailable"}
                  >
                    {condition === "ready" ? "Reconfigure" : condition === "partial" ? "Finish setup" : "Set up"}
                  </button>
                ) : (
                  <span className="provider-row__local">Nothing to set up</span>
                )}

                {provider.probe && counts.done > 0 && (
                  <button
                    type="button"
                    className="settings-quiet"
                    onClick={() => void test(provider.id)}
                    disabled={probing === provider.id}
                  >
                    {probing === provider.id ? "Testing…" : "Test"}
                  </button>
                )}

                {setupHost(provider) && (
                  <button
                    type="button"
                    className="provider-link"
                    onClick={() => {
                      void openUrl(provider.setupUrl).catch(() => {
                        notify({ tone: "error", message: "Could not open the browser." });
                      });
                    }}
                  >
                    Get a key
                    <Icon name="spark" size={12} />
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      <p className="settings-footnote">
        <Hint label="What happens when a provider has several values">
          LiveKit's credential is a server address, an API key and an API secret. Each is stored separately, so
          "two of three" is visible rather than being reported as either complete or absent.
        </Hint>
        A provider with several values needs all of them before it can be used.
      </p>
    </div>
  );
}

/** One connectivity verdict, next to the provider it is about. */
function ProbeResult({ outcome }: { outcome: ProbeOutcome }) {
  const copy = {
    valid: { label: "Works", detail: "The provider accepted this credential.", tone: "ok" },
    rejected: { label: "Rejected", detail: "The provider refused it — wrong, revoked or expired.", tone: "bad" },
    inconclusive: { label: "Could not tell", detail: "The provider could not be asked. Not a sign the key is bad.", tone: "warn" },
    no_secret: { label: "Nothing stored", detail: "There is no value to check yet.", tone: "warn" },
    no_probe: { label: "Not testable", detail: "No cheap authenticated request is known for this provider.", tone: "quiet" },
  }[outcome.verdict];

  const meta = [
    outcome.latencyMs !== undefined ? `${outcome.latencyMs} ms` : null,
    outcome.status !== undefined ? `HTTP ${outcome.status}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <p className="provider-probe" data-tone={copy.tone} role="status">
      <span className="provider-probe__dot" aria-hidden="true" />
      <strong>{copy.label}</strong>
      <span>
        {copy.detail}
        {outcome.detail ? ` ${outcome.detail}` : ""}
        {meta ? ` (${meta})` : ""}
      </span>
    </p>
  );
}
