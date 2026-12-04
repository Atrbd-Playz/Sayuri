import { useCallback, useEffect, useState } from "react";

import { Hint } from "../../../components/ui/hint";
import { Switch } from "../../../components/ui/switch";
import { getConfig } from "../../../features/settings/aiConfigClient";
import type { MusicSettings } from "../../../features/settings/aiConfigTypes";
import {
  describeLibrary,
  inspectMusicFolder,
  pickMusicFolder,
  saveMusicSettings,
  type MusicFolder,
} from "../../../features/settings/musicClient";
import { SettingRow } from "../components/SettingRow";
import { SettingsPageHeader } from "../components/SettingsPageHeader";

/**
 * What Sayu is allowed to reach on this computer.
 *
 * ## Why the Music tab became this screen
 *
 * It was a **library browser** — a search box, a playlist rail, and every track in
 * the folder — and the reported complaint was *"there's so much loading in the
 * music settings"*. Two separate problems lived behind that one sentence:
 *
 * - It started a Python interpreter on open, and then asked for the same folder's
 *   contents a *second* time with an empty query.
 * - Most of what it drew was **not a setting**. A filename is not a preference.
 *
 * So the list is gone. What is left is the part that genuinely is a permission:
 * **which folder she may read**, and whether she may play from it. The count is
 * the only thing on this screen allowed to start a process, because pointing
 * Sayu at `D:\Music` when the music is in `D:\Music\Library` is otherwise
 * completely silent.
 */
export function PermissionsPage() {
  const [settings, setSettings] = useState<MusicSettings>({});
  const [folder, setFolder] = useState<MusicFolder | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const library = (settings.library ?? "").trim();
  const enabled = settings.enabled !== "off";

  /** Read the folder once per change, and never on the home page. */
  const inspect = useCallback(async (path: string, isRecursive: boolean) => {
    if (!path) {
      setFolder(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      setFolder(await inspectMusicFolder(path, isRecursive));
    } catch (cause) {
      setFolder(null);
      setError(cause instanceof Error ? cause.message : "That folder could not be read.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const { document } = await getConfig();
        if (!live) return;
        const saved = document.media ?? {};
        setSettings(saved);
        await inspect((saved.library ?? "").trim(), saved.recursive !== false);
      } catch (cause) {
        if (live) {
          setError(cause instanceof Error ? cause.message : "Your settings could not be read.");
          setLoading(false);
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [inspect]);

  /** Write the section and re-read what the worker will actually do with it. */
  const write = useCallback(
    async (patch: MusicSettings) => {
      setSaving(true);
      setError(null);
      try {
        await saveMusicSettings(patch);
        setSettings(patch);
        await inspect((patch.library ?? "").trim(), patch.recursive !== false);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "That could not be saved.");
      } finally {
        setSaving(false);
      }
    },
    [inspect],
  );

  const choose = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      // Cancelling resolves to `null` and is a decision, not a failure — so this
      // returns without touching the document or showing anything.
      const chosen = await pickMusicFolder();
      if (!chosen) return;
      await write({ ...settings, library: chosen.path });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That folder could not be used.");
    } finally {
      setBusy(false);
    }
  }, [settings, write]);

  const state = describeLibrary(settings, folder, loading);

  return (
    <div className="settings-page">
      <SettingsPageHeader section="permissions" />

      <section className="settings-section">
        <div className="settings-section-head">
          <h2>Your music</h2>
          <p>
            One folder on this computer. Sayu reads the names inside it to find a song you ask for, then hands the
            file — or an ordered queue of them — to whatever player you already use. She never changes, moves or
            deletes anything, and nothing about your music leaves the machine.
          </p>
          <div className="settings-section-help">
            <Hint label="Why a folder and not a search box">
              A filename is not a setting. Sayu searches by what you *said* and tolerates spelling, so a text box
              matching characters would only be a worse version of asking her.
            </Hint>
          </div>
        </div>

        <div className="settings-group">
          <SettingRow
            id="permissions.library"
            label="The folder she may read"
            description={library || "No folder has been chosen yet."}
            help="Choose the folder your songs are actually in rather than its parent — she searches inside it, so pointing her one level too high is the mistake that makes her say she cannot find things you can see."
            layout="stacked"
          >
            <div className="permission-folder">
              <div className="permission-folder__actions">
                <button
                  type="button"
                  className="settings-primary"
                  onClick={() => void choose()}
                  disabled={busy || saving}
                >
                  {busy ? "Choosing…" : library ? "Choose a different folder" : "Choose a folder"}
                </button>
                {library && (
                  <button
                    type="button"
                    className="settings-secondary"
                    onClick={() => void write({ ...settings, library: "" })}
                    disabled={busy || saving}
                  >
                    Revoke access
                  </button>
                )}
              </div>
              <p
                className={`permission-state permission-state--${state.tone}`}
                role={state.tone === "error" ? "alert" : "status"}
              >
                {state.text}
              </p>
            </div>
          </SettingRow>

          <SettingRow
            id="permissions.playback"
            label="Let Sayu play from it"
            description="She can open a track, or an ordered queue, in your own player."
            help="On by default, because the boundary is small: one folder you chose, and no verb that moves, renames or deletes anything. A song she starts keeps playing after the call ends, because the player's own window owns it — skip, pause and stop are that window's controls."
          >
            <Switch
              label="Let Sayu play from it"
              hideLabel
              value={enabled ? "true" : "false"}
              onChange={(next) => void write({ ...settings, enabled: next === "true" ? "on" : "off" })}
              disabled={saving || !library}
            />
          </SettingRow>

          <SettingRow
            id="permissions.recursive"
            label="Look inside subfolders"
            description="Includes the folders inside the one you chose."
            help="On by default, and usually what you want: a folder called 'vocal' is very often inside a folder called 'Music'. Turn it off to use only tracks sitting directly in the chosen folder."
          >
            <Switch
              label="Look inside subfolders"
              hideLabel
              value={settings.recursive !== false ? "true" : "false"}
              onChange={(next) => void write({ ...settings, recursive: next === "true" })}
              disabled={saving || !library}
            />
          </SettingRow>
        </div>

        {!library && (
          <p className="settings-empty-note">
            Nothing is reachable until a folder is chosen. She says so plainly rather than silently doing nothing.
          </p>
        )}
      </section>

      {error && (
        <p className="settings-inline-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
