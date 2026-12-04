import { useEffect, useMemo, useState } from "react";

import { Dropdown } from "../../../components/ui/dropdown";
import { Switch } from "../../../components/ui/switch";
import type { ConfigDocument, LifecycleSettings, WakeSettings } from "../../../features/settings/aiConfigTypes";
import { listWakeDevices } from "../../../features/settings/aiConfigClient";
import { AiSaveFooter, type AiSaveFooterProps } from "../components/AiSaveFooter";
import { SettingRow } from "../components/SettingRow";
import { SettingsPageHeader } from "../components/SettingsPageHeader";

const DEFAULT_WAKE: Required<WakeSettings> = {
  enabled: "off",
  phrases: ["hey sayuri", "ok sayuri"],
  threshold: 0.05,
  cooldownMs: 1200,
  inputDevice: "",
};

const DEFAULT_LIFECYCLE: Required<LifecycleSettings> = {
  idleTimeoutSeconds: 45,
  greeting: "auto",
  autostart: "off",
};

const IDLE_TIMEOUTS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "30", label: "30 seconds" },
  { value: "45", label: "45 seconds" },
  { value: "60", label: "1 minute" },
  { value: "120", label: "2 minutes" },
  { value: "0", label: "Never automatically" },
];

const GREETINGS: ReadonlyArray<{ value: LifecycleSettings["greeting"] & string; label: string }> = [
  { value: "auto", label: "Skip when a request was captured" },
  { value: "always", label: "Always greet" },
  { value: "never", label: "Never greet" },
];

type WakePageProps = Omit<AiSaveFooterProps, "onSave"> & {
  document: ConfigDocument;
  isEnvironmentBacked: boolean;
  onChange: (document: ConfigDocument) => void;
  onSave: () => void;
};

/**
 * When Sayu listens, and how long she stays.
 *
 * ## Three groups, in the order the questions come
 *
 * *Getting her attention* — the phrase, the microphone and the sensitivity.
 * *After a conversation* — how long she stays and whether she greets you.
 * *Starting with the machine* — the one control that changes something outside
 * this app's own settings file (a Windows Run entry).
 *
 * The last group is deliberately separate and last. Registering a program to
 * start at login is a different kind of act from choosing a microphone, and a
 * row between the threshold and the greeting would read as one more preference.
 */
export function WakePage({
  document,
  isEnvironmentBacked,
  onChange,
  onSave,
  onDiscard,
  canSave,
  saving,
  hasUnsavedChanges,
  saveError,
}: WakePageProps) {
  const [devices, setDevices] = useState<string[]>([]);
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const wake = useMemo(() => ({ ...DEFAULT_WAKE, ...document.wake }), [document.wake]);
  const lifecycle = useMemo(
    () => ({ ...DEFAULT_LIFECYCLE, ...document.lifecycle }),
    [document.lifecycle],
  );
  const enabled = wake.enabled === "on";
  const autostart = lifecycle.autostart === "on";

  useEffect(() => {
    let active = true;
    void listWakeDevices()
      .then((available) => {
        if (active) setDevices(available);
      })
      .catch((cause) => {
        if (active) {
          setDeviceError(cause instanceof Error ? cause.message : "Microphones could not be listed.");
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const updateWake = (patch: Partial<WakeSettings>) => {
    onChange({ ...document, wake: { ...wake, ...patch } });
  };

  const updateLifecycle = (patch: Partial<LifecycleSettings>) => {
    onChange({ ...document, lifecycle: { ...lifecycle, ...patch } });
  };

  return (
    <div className="settings-page">
      <SettingsPageHeader section="wake" />

      <section className="settings-section">
        <div className="settings-section-head">
          <h2>Getting her attention</h2>
          <p>Wake detection runs on this computer. A conversation only starts after the phrase is heard.</p>
        </div>

        <div className="settings-group">
          <SettingRow
            id="wake.enabled"
            label="Listen for the wake phrase"
            description="Grants Sayu the selected microphone while the desktop runtime is running."
            help="Audio is processed locally for wake detection. Nothing is sent anywhere until a conversation actually starts."
          >
            <Switch
              label="Listen for Sayu's wake phrase"
              hideLabel
              value={enabled ? "true" : "false"}
              onChange={(value) => updateWake({ enabled: value === "true" ? "on" : "off" })}
            />
          </SettingRow>

          <SettingRow
            id="wake.microphone"
            label="Microphone"
            description={deviceError ?? (devices.length === 0 ? "No input devices were reported by Windows." : "The input wake detection listens to.")}
            help="Choose the same input device you use to speak to Sayu. System default follows Windows' current default input."
          >
            <Dropdown
              label="Microphone"
              value={wake.inputDevice}
              onChange={(value) => updateWake({ inputDevice: value })}
              placeholder="System default"
              disabled={devices.length === 0 || !enabled}
              options={devices.map((device) => ({ value: device, label: device }))}
              className="settings-control"
            />
          </SettingRow>

          <SettingRow
            id="wake.threshold"
            label="Detection threshold"
            description="Lower is more sensitive. Raise it if ordinary speech wakes her."
            help="A lower threshold causes false wake-ups; a higher one makes her miss the phrase. 0.05 is the bundled model's default."
          >
            <div className="settings-slider">
              <input
                type="range"
                min="0"
                max="1"
                step="0.01"
                value={wake.threshold}
                aria-label="Wake detection threshold"
                onChange={(event) => updateWake({ threshold: Number(event.target.value) })}
                disabled={!enabled}
              />
              <span className="settings-value">{wake.threshold.toFixed(2)}</span>
            </div>
          </SettingRow>

          {/* Read-only on purpose: the phrases are the tokens in the bundled
              keyword file, and a text box here would invite an edit the detector
              cannot honour. */}
          <SettingRow
            id="wake.phrases"
            label="Wake phrases"
            description="Recognised by the bundled detector."
            help="These are the tokens in the local keyword model. Changing them needs a different model file, not a setting."
            layout="stacked"
          >
            <div className="settings-chips">
              {wake.phrases.map((phrase) => (
                <span className="settings-chip" key={phrase}>
                  {phrase}
                </span>
              ))}
            </div>
          </SettingRow>
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <h2>After a conversation</h2>
          <p>How long she stays present, and whether she says anything when she arrives.</p>
        </div>

        <div className="settings-group">
          <SettingRow
            id="wake.idleTimeout"
            label="Return to sleep after"
            description="Silence for this long ends the session."
            help="The clock is suspended while she is thinking, speaking, running a tool or waiting on an approval — so a slow turn cannot put her to sleep mid-answer."
          >
            <Dropdown
              label="Return to sleep after"
              value={String(lifecycle.idleTimeoutSeconds)}
              onChange={(value) => updateLifecycle({ idleTimeoutSeconds: Number(value) })}
              options={IDLE_TIMEOUTS}
              className="settings-control"
            />
          </SettingRow>

          <SettingRow
            id="wake.greeting"
            label="Greeting"
            description="What she says when a session begins."
            help="The default skips the greeting when your wake phrase already carried the request, which is what makes a one-shot request feel like one."
          >
            <Dropdown
              label="Greeting"
              value={lifecycle.greeting}
              onChange={(value) => updateLifecycle({ greeting: value as LifecycleSettings["greeting"] })}
              options={GREETINGS.map((greeting) => ({ value: greeting.value, label: greeting.label }))}
              className="settings-control"
            />
          </SettingRow>
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-section-head">
          <h2>Starting with the machine</h2>
          <p>Sayu only hears her wake phrase while she is running, so an always-on companion has to be started by the system.</p>
        </div>

        <div className="settings-group">
          <SettingRow
            id="wake.autostart"
            label="Start Sayu when I sign in"
            description="Adds an entry for your Windows account, and removes it again when turned off."
            help="Nothing is registered while this is off. This is the only switch on this screen that changes something outside Sayu's own settings."
            tone="danger"
          >
            <Switch
              label="Start Sayu when I sign in"
              hideLabel
              value={autostart ? "true" : "false"}
              onChange={(value) => updateLifecycle({ autostart: value === "true" ? "on" : "off" })}
            />
          </SettingRow>
        </div>
      </section>

      {isEnvironmentBacked && (
        <p className="notice">
          These settings are saved with the desktop configuration. Saving makes the wake settings take effect.
        </p>
      )}

      <AiSaveFooter
        onSave={onSave}
        onDiscard={onDiscard}
        canSave={canSave}
        saving={saving}
        hasUnsavedChanges={hasUnsavedChanges}
        saveError={saveError}
        what="wake settings"
      />
    </div>
  );
}
