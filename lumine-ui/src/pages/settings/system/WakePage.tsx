import { useEffect, useMemo, useState } from "react";

import { Dropdown } from "../../../components/ui/dropdown";
import { Switch } from "../../../components/ui/switch";
import type { ConfigDocument, LifecycleSettings, WakeSettings } from "../../../features/settings/aiConfigTypes";
import { listWakeDevices } from "../../../features/settings/aiConfigClient";
import { AiSaveFooter, type AiSaveFooterProps } from "../components/AiSaveFooter";
import { Field } from "../components/Field";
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
        <h2 className="settings-section-title">Wake phrase</h2>
        <p className="field-hint text-faint text-[11.5px] leading-[1.5]">
          Wake detection runs locally. Turning it on grants Sayu access to the selected microphone while
          the desktop runtime is running.
        </p>
        <div className="settings-block mt-4">
          <Switch
            label="Listen for Sayu's wake phrase"
            value={enabled ? "true" : "false"}
            onChange={(value) => updateWake({ enabled: value === "true" ? "on" : "off" })}
            help="The microphone audio is processed on this computer for wake detection. A conversation starts only after a wake phrase is detected."
          />
        </div>

        <Field
          label="Microphone"
          help="Choose the same input device you use to speak to Sayu. System default follows Windows' current default input."
          hint={deviceError ?? (devices.length === 0 ? "No input devices were reported by Windows." : undefined)}
        >
          <Dropdown
            label="Microphone"
            value={wake.inputDevice}
            onChange={(value) => updateWake({ inputDevice: value })}
            placeholder="System default"
            disabled={devices.length === 0}
            options={devices.map((device) => ({ value: device, label: device }))}
          />
        </Field>

        <Field
          label="Detection threshold"
          help="A lower threshold is more sensitive and can cause false wake-ups. Raise it if ordinary speech triggers Sayu; lower it only if she regularly misses your wake phrase."
          hint={wake.threshold.toFixed(2)}
        >
          <input
            type="range"
            min="0"
            max="1"
            step="0.01"
            value={wake.threshold}
            onChange={(event) => updateWake({ threshold: Number(event.target.value) })}
          />
        </Field>

        {/* Read-only on purpose: the phrases are the tokens in the bundled
            keyword file, and a text box here would invite an edit the detector
            cannot honour. What the file actually holds is decided by Q2's
            measurement, and the runtime reads the same list this shows. */}
        <Field
          label="Wake phrases"
          hint="The bundled detector recognizes these phrases."
        >
          <div className="flex flex-wrap gap-2">
            {wake.phrases.map((phrase) => (
              <span className="settings-chip" key={phrase}>{phrase}</span>
            ))}
          </div>
        </Field>
      </section>

      <section className="settings-section">
        <h2 className="settings-section-title">After a conversation</h2>
        <Field label="Return to sleep after">
          <Dropdown
            label="Return to sleep after"
            value={String(lifecycle.idleTimeoutSeconds)}
            onChange={(value) => updateLifecycle({ idleTimeoutSeconds: Number(value) })}
            options={IDLE_TIMEOUTS}
          />
        </Field>
        <Field label="Greeting">
          <Dropdown
            label="Greeting"
            value={lifecycle.greeting}
            onChange={(value) => updateLifecycle({ greeting: value as LifecycleSettings["greeting"] })}
            options={GREETINGS.map((greeting) => ({ value: greeting.value, label: greeting.label }))}
          />
        </Field>
      </section>

      <section className="settings-section">
        <h2 className="settings-section-title">When Windows starts</h2>
        <p className="field-hint text-faint text-[11.5px] leading-[1.5]">
          Sayu only hears her wake phrase while she is running, so an always-on companion has to be
          started by the system. It is off until you ask for it, and turning it off takes the entry
          back out again.
        </p>
        <div className="settings-block mt-4">
          <Switch
            label="Start Sayu when I sign in"
            value={autostart ? "true" : "false"}
            onChange={(value) => updateLifecycle({ autostart: value === "true" ? "on" : "off" })}
            help="Adds Sayu to the programs Windows starts for your account, and removes that entry again when you turn this off. Nothing is registered while this is off."
          />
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
