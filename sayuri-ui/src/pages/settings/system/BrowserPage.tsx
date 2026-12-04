import { useEffect, useState } from "react";

import { Dropdown } from "../../../components/ui/dropdown";
import { getConfig, saveConfig } from "../../../features/settings/aiConfigClient";
import type { ConfigDocument, PersonalBrowserEngine } from "../../../features/settings/aiConfigTypes";
import { SettingRow } from "../components/SettingRow";
import { SettingsPageHeader } from "../components/SettingsPageHeader";

const ENGINE_OPTIONS = [
  {
    value: "auto",
    label: "Automatic",
    hint: "Use Brave when installed; otherwise use Playwright Chromium.",
  },
  {
    value: "brave",
    label: "Brave",
    hint: "Use the installed Brave executable with Sayu's own browser profile.",
  },
  {
    value: "chromium",
    label: "Playwright Chromium",
    hint: "Use the browser installed by Playwright.",
  },
] as const;

export function BrowserPage() {
  const [document, setDocument] = useState<ConfigDocument | null>(null);
  const [engine, setEngine] = useState<PersonalBrowserEngine>("auto");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let live = true;
    void getConfig()
      .then(({ document: current }) => {
        if (!live) return;
        setDocument(current);
        const savedEngine = current.desktop?.browsers?.personalEngine;
        setEngine(
          savedEngine === "brave" || savedEngine === "chromium" ? savedEngine : "auto",
        );
      })
      .catch((cause: unknown) => {
        if (live) {
          setError(cause instanceof Error ? cause.message : "The browser setting could not be read.");
        }
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, []);

  const save = async () => {
    if (!document || saving) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    const next: ConfigDocument = {
      ...document,
      desktop: {
        ...document.desktop,
        browsers: {
          ...document.desktop?.browsers,
          personalEngine: engine,
        },
      },
    };
    try {
      await saveConfig(next);
      setDocument(next);
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The browser setting could not be saved.");
    } finally {
      setSaving(false);
    }
  };

  const canSave = document !== null && !loading && !saving && engine !== (document.desktop?.browsers?.personalEngine ?? "auto");

  return (
    <div className="settings-page">
      <SettingsPageHeader section="browser" />

      <section className="settings-section">
        <div className="settings-section-head">
          <h2>Sayu’s personal browser</h2>
          <p>
            This controls the pages Sayu opens with her browser tools. It does not change which browser opens your
            own links.
          </p>
        </div>

        <div className="settings-group">
          <SettingRow
            id="browser.engine"
            label="Browser engine"
            description="Her own window, always on a profile of her own."
            help="Sayu's browser never uses your Brave profiles. She starts signed out everywhere, and sign-ins she receives persist in her window. If a Brave window is already open on your side, Sayu opens her own separate window."
          >
            <Dropdown
              label="Personal browser engine"
              value={engine}
              options={ENGINE_OPTIONS}
              onChange={(value) => {
                if (value === "auto" || value === "brave" || value === "chromium") {
                  setEngine(value);
                  setSaved(false);
                }
              }}
              disabled={loading || saving}
              className="settings-control"
            />
          </SettingRow>
        </div>

        <p className="settings-footnote">
          Sayu does not apply its own ad filter — Brave’s default Shields handle ads, and YouTube may still interrupt
          playback. Close her browser and reopen it for a new engine to take effect.
        </p>

        <div className="settings-save-row">
          <button type="button" className="settings-primary" onClick={() => void save()} disabled={!canSave}>
            {saving ? "Saving…" : "Save browser"}
          </button>
          {saved && (
            <span role="status" className="settings-saved">
              Saved for the next browser start.
            </span>
          )}
        </div>

        {loading && <p className="validation is-pending">Loading browser settings…</p>}
        {error && <p className="validation is-error" role="alert">{error}</p>}
      </section>
    </div>
  );
}
