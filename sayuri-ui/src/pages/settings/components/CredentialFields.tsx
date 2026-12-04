import { useEffect, useId, useState } from "react";

/**
 * One credential, however many values it is made of.
 *
 * ## Why this is a component and not three `SecretField`s
 *
 * `SecretField` saves one value per submit, which is right for the directory —
 * "replace the API secret" is a complete action. It is wrong for guided setup:
 * a person following a wizard should be able to paste all three LiveKit values
 * and press Continue once, and a flow that makes them press Save three times
 * reads as three tasks.
 *
 * This form holds the values in component state only for as long as it is
 * mounted and hands them to the caller together. It is never persisted by the
 * frontend, and the caller writes each one through the same write-only Tauri
 * command the directory uses.
 *
 * ## What it refuses to do
 *
 * - **It never shows a stored value.** A credential is write-only; an empty box
 *   next to a stored one is genuinely ambiguous, so each row states its own
 *   situation instead of leaving the user to infer it.
 * - **It does not clear the inputs on a failure.** The one thing worse than a
 *   rejected save is a rejected save that also discards what was pasted.
 * - **It does not call a value validated.** Saving and testing are different
 *   verbs, and this form only saves.
 */
export type CredentialFieldSlot = {
  /** The environment variable this value becomes. Doubles as the keyring slot. */
  env: string;
  label: string;
  kind: "secret" | "text" | "url";
  help?: string;
  stored: boolean;
  storedLast4?: string | null;
  inEnv?: boolean;
};

export type CredentialFieldsProps = {
  slots: CredentialFieldSlot[];
  /** Receives only the values the user actually typed, keyed by `env`. */
  onSubmit: (values: Record<string, string>) => Promise<void>;
  submitLabel: string;
  busy?: boolean;
  error?: string | null;
  onCancel?: () => void;
  cancelLabel?: string;
  /** Focus the first empty field. Off when the block is opened by a click that
      should not steal focus from the control the user pressed. */
  autoFocus?: boolean;
  children?: React.ReactNode;
};

export function CredentialFields({
  slots,
  onSubmit,
  submitLabel,
  busy = false,
  error = null,
  onCancel,
  cancelLabel = "Cancel",
  autoFocus = true,
  children,
}: CredentialFieldsProps) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const baseId = useId();

  useEffect(() => {
    if (!autoFocus) return;
    // The first field that still needs a value, not simply the first field:
    // every input used to focus itself, so the last one won and a LiveKit
    // setup put the caret in the API secret box when the gate had asked for a
    // server address.
    const target = slots.find((slot) => !slot.stored && !slot.inEnv)?.env ?? slots[0]?.env;
    if (!target) return;
    const node = document.getElementById(`${baseId}-${target}`);
    if (node instanceof HTMLInputElement) node.focus();
  }, [autoFocus, slots, baseId]);

  // Leaving a revealed key on screen is how a credential ends up in a
  // screenshot. One timer for the whole form, restarted on each reveal.
  const anyRevealed = Object.values(revealed).some(Boolean);
  useEffect(() => {
    if (!anyRevealed) return;
    const timer = window.setTimeout(() => setRevealed({}), 30_000);
    return () => window.clearTimeout(timer);
  }, [anyRevealed, revealed]);

  const entered = Object.entries(values).filter(([, value]) => value.trim().length > 0);
  const canSubmit = entered.length > 0 && !busy;

  return (
    <form
      className="credential-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSubmit) return;
        void onSubmit(Object.fromEntries(entered.map(([env, value]) => [env, value.trim()])));
      }}
    >
      <ul className="credential-form__rows">
        {slots.map((slot) => {
          const masked = slot.kind === "secret";
          const fieldId = `${baseId}-${slot.env}`;
          const filled = values[slot.env]?.trim().length > 0;
          const state = slot.stored
            ? slot.storedLast4
              ? `Stored ····${slot.storedLast4}`
              : "Stored"
            : slot.inEnv
              ? "Set in agent/.env"
              : "Needed";
          return (
            <li className="credential-field" key={slot.env} data-filled={filled}>
              <div className="credential-field__head">
                <label htmlFor={fieldId}>{slot.label}</label>
                <span
                  className="credential-field__state"
                  data-state={slot.stored || slot.inEnv ? "done" : "owed"}
                >
                  {state}
                </span>
              </div>

              <div className="credential-field__input">
                <input
                  id={fieldId}
                  type={masked && !revealed[slot.env] ? "password" : "text"}
                  value={values[slot.env] ?? ""}
                  onChange={(event) =>
                    setValues((current) => ({ ...current, [slot.env]: event.target.value }))
                  }
                  placeholder={
                    slot.stored || slot.inEnv
                      ? "Leave empty to keep the stored value"
                      : slot.kind === "url"
                        ? "https://your-project.livekit.cloud"
                        : slot.kind === "text"
                          ? "Paste the value"
                          : "Paste the key"
                  }
                  spellCheck={false}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  data-1p-ignore
                  data-lpignore="true"
                  data-bwignore
                />
                {masked && (
                  <button
                    type="button"
                    className="credential-field__reveal"
                    aria-pressed={Boolean(revealed[slot.env])}
                    aria-label={revealed[slot.env] ? `Hide ${slot.label}` : `Show ${slot.label}`}
                    onClick={() =>
                      setRevealed((current) => ({ ...current, [slot.env]: !current[slot.env] }))
                    }
                  >
                    {revealed[slot.env] ? "Hide" : "Show"}
                  </button>
                )}
              </div>

              {slot.help && <p className="credential-field__help">{slot.help}</p>}
            </li>
          );
        })}
      </ul>

      {children}

      {error && (
        <p className="settings-inline-error" role="alert">
          {error}
        </p>
      )}

      <div className="credential-form__actions">
        <button type="submit" className="settings-primary" disabled={!canSubmit}>
          {busy ? "Storing…" : submitLabel}
        </button>
        {onCancel && (
          <button type="button" className="settings-secondary" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </button>
        )}
        <span className="credential-form__note">
          Saved to your system credential store. Sayu never writes a key to a file and never shows one back.
        </span>
      </div>
    </form>
  );
}
