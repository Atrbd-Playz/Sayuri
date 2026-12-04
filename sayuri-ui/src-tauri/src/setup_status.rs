//! Can this install actually hold a conversation?
//!
//! The voice path needs three things before a room is worth joining: a
//! credential for every provider the active profile names, a credential for
//! LiveKit itself, and a configuration that validates. None of them were
//! checked together in one place, so the failure surfaced as an unhandled 401
//! inside a session the user had already started talking into.
//!
//! ## Why this is one command and not three
//!
//! The onboarding screen has to answer a single question — "may I talk to
//! Sayu yet?" — and the honest answer needs all three inputs. Asking the
//! webview to assemble it would mean shipping the provider catalog, the
//! keyring status and the diagnostics to the frontend and reimplementing this
//! reduction in TypeScript, where it could disagree with the worker.
//!
//! ## What this never returns
//!
//! No secret, in any field. A credential is reported as a boolean plus, when one
//! is stored, its last four characters — the same redaction the settings screen
//! already shows. Environment variable *names* are included because they are
//! documentation, not secrets, and they are the only thing a user can act on if
//! they are configuring through `agent/.env` instead of the wizard.

use std::collections::BTreeSet;
use std::env;

use serde::Serialize;
use serde_json::Value;

use crate::credentials::{CredentialStore, OsCredentialStore};

/// How to draw one field of a multi-part credential.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlotInfo {
    /// The environment variable the value belongs in. Doubles as the keyring slot
    /// name, so the field drawn and the variable the worker reads cannot drift.
    pub env: String,
    /// A name a person can act on: "Server URL", not "LIVEKIT_URL".
    pub label: String,
    /// `url` fields hold an address and are shown in the clear so a typo is
    /// visible; `secret` is masked. A value named like a credential is always
    /// masked -- the Python catalog refuses to declare otherwise.
    pub kind: String,
    pub help: String,
}

/// Whether one variable of a multi-part credential has a value.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlotStatus {
    pub env: String,
    pub label: String,
    /// `url` fields hold an address and are shown in the clear so a typo is
    /// visible; `secret` is masked. A value named like a credential is always
    /// masked -- the Python catalog refuses to declare otherwise.
    pub kind: String,
    pub help: String,
    /// A value is held in the OS keyring for this variable specifically.
    pub stored: bool,
    /// At most the final four characters, so a person can tell *which* of three
    /// near-identical keys they pasted into the right field.
    pub stored_last4: Option<String>,
    /// A value is set in the environment for this variable specifically.
    pub in_env: bool,
}

impl SlotStatus {
    /// Whether this one variable is satisfied, by either route.
    pub fn is_satisfied(&self) -> bool {
        self.stored || self.in_env
    }
}

/// One provider the active profile cannot run without.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequiredCredential {
    pub id: String,
    pub label: String,
    /// Where to get a key. Opened by the onboarding screen's button.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setup_url: Option<String>,
    /// Environment variable names the worker reads. Never a value.
    pub key_env: Vec<String>,
    /// One entry per `key_env` variable, so the wizard draws a field for each
    /// rather than one field that a single value cannot fill.
    pub key_slots: Vec<SlotInfo>,
    /// Per-variable state, in the same order as `key_slots`.
    ///
    /// The wizard cannot do its job without this. A provider that is two thirds
    /// stored has to be able to say *which* two, or reopening it shows three
    /// blank fields, which is indistinguishable from having stored nothing — and
    /// is how saving one of LiveKit's three variables came to look like saving
    /// all of them.
    pub slots: Vec<SlotStatus>,
    /// What this provider is doing in the profile, for the wizard's subtitle.
    pub capabilities: Vec<String>,
    /// **Any** of this provider's variables is held in the OS keyring.
    ///
    /// Provider-level on purpose, and deliberately weaker than
    /// [`Self::is_satisfied`]. This is the "has any value at all" signal a label
    /// or a badge wants. Deciding whether a call can be attempted uses the
    /// per-slot `missing` list instead.
    pub stored: bool,
    /// At most the final four characters of a stored key. Of the first stored
    /// slot, which is as much as a single tail can honestly describe.
    pub stored_last4: Option<String>,
    /// A key is set in the environment (`agent/.env`, or injected at spawn).
    pub in_env: bool,
    /// True when the provider needs no credential at all, like Silero.
    pub local: bool,
    /// Which of this provider's variables still have no value anywhere.
    ///
    /// A provider with one key is either satisfied or not, so this is empty or
    /// holds that one name. A provider with several -- LiveKit needs a URL, an
    /// API key and an API secret -- is only satisfied when the list is empty,
    /// because two of the three is a credential that cannot connect. The first
    /// version of the gate asked only "is there any value for this provider",
    /// which is why it reported ready for a LiveKit install that could never
    /// join a room.
    pub missing: Vec<String>,
}

impl RequiredCredential {
    /// Whether a session can be attempted with what is on this machine.
    ///
    /// Deliberately *presence*, not validity. Proving a key works means making
    /// a billable request to a third party, and the onboarding screen is not the
    /// place to spend that unasked; the Providers page has an explicit "Test"
    /// for it. What the gate must not do is block someone whose key is fine
    /// because the network happened to be down.
    pub fn is_satisfied(&self) -> bool {
        self.local || self.missing.is_empty()
    }
}

/// The whole answer, so the frontend makes one call and renders it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupStatus {
    /// Every provider the active profile names, plus LiveKit, in a stable order.
    pub required: Vec<RequiredCredential>,
    /// True when nothing is missing. The single boolean the voice path gates on.
    pub ready: bool,
    /// The profile the requirements were derived from, for the wizard's heading.
    pub active_profile: Option<String>,
    /// True when the configuration came from a saved document rather than
    /// `agent/.env`. The wizard offers to save one only in this case.
    pub configured_in_app: bool,
    /// Why the configuration is not usable, when it is not. Validation's own
    /// words, so the gate never invents a reason the worker did not give.
    pub blocking: Vec<String>,
}

/// Provider ids the active profile names, in the order a stage list reads.
fn providers_in_use(document: &Value) -> Vec<String> {
    let mut found: BTreeSet<String> = BTreeSet::new();
    let Some(profile) = document.get("activeProfileId").and_then(Value::as_str) else {
        return Vec::new();
    };
    let Some(profiles) = document.get("profiles").and_then(Value::as_array) else {
        return Vec::new();
    };
    let Some(active) = profiles
        .iter()
        .find(|entry| entry.get("id").and_then(Value::as_str) == Some(profile))
    else {
        return Vec::new();
    };

    // A realtime profile names its provider at the top and, in half-cascade
    // mode, a separate TTS underneath. A pipeline profile names one per stage.
    // Both shapes are walked rather than pattern-matched, so a stage added later
    // is picked up by the gate without another edit here.
    fn collect(node: &Value, into: &mut BTreeSet<String>) {
        match node {
            Value::Object(map) => {
                for (key, value) in map {
                    if key == "provider" {
                        if let Some(id) = value.as_str() {
                            if !id.trim().is_empty() {
                                into.insert(id.to_string());
                            }
                        }
                    }
                    collect(value, into);
                }
            }
            Value::Array(items) => {
                for item in items {
                    collect(item, into);
                }
            }
            _ => {}
        }
    }
    collect(active, &mut found);
    found.into_iter().collect()
}

/// Which variables hold a value without the keyring's help.
///
/// ## Why this is not just `env::var_os`
///
/// A variable has two routes to a value, and only one of them used to be
/// checked. `agent/.env` is read by `agent.py` — inside the child — with
/// `load_dotenv(override=False)`. This process never opens that file, so
/// `env::var_os` here answered for the desktop shell's own environment and
/// nothing else.
///
/// That is not a corner case: the shipped profile is `env-realtime`, whose whole
/// definition is that its keys come from the environment. Every call on such an
/// install was refused with "… is not set" for a key that was on disk and that
/// the worker was already using, which is exactly the first-run failure this
/// module exists to prevent, one layer along.
///
/// So `agent/env_presence.py` is asked what `.env` supplies, and the answer is
/// names. Presence only, from both routes: reading a value would put a secret in
/// this process, and the gate cannot be the thing that leaks one.
#[derive(Debug, Default, Clone)]
pub struct EnvironmentValues {
    /// Names `agent/.env` supplies, as the probe reported them.
    dotenv: BTreeSet<String>,
}

impl EnvironmentValues {
    pub fn from_dotenv(names: impl IntoIterator<Item = String>) -> Self {
        Self {
            dotenv: names.into_iter().collect(),
        }
    }

    /// Whether this variable has a value, by either route.
    ///
    /// An empty value is not a value: `CARTESIA_API_KEY=` in a `.env` file parses
    /// to `""`, and treating that as present is how a machine ends up
    /// "configured" and then 401s.
    pub fn has(&self, name: &str) -> bool {
        env::var_os(name).is_some_and(|value| !value.is_empty()) || self.dotenv.contains(name)
    }
}

/// Whether any of a provider's variables holds a value.
fn present_in_env(key_env: &[String], values: &EnvironmentValues) -> bool {
    key_env.iter().any(|name| values.has(name))
}

/// The variables of `key_env` that hold no value anywhere but the keyring.
fn missing_from_env(key_env: &[String], values: &EnvironmentValues) -> Vec<String> {
    key_env
        .iter()
        .filter(|name| !values.has(name))
        .cloned()
        .collect()
}

/// Answer "may I talk to Sayu yet?" in one call.
///
/// Fails soft in one direction only. If the catalog cannot be read, this
/// returns an error rather than an optimistic `ready: true`, because an
/// unanswerable question must not open the gate.
///
/// ## Why it shares the catalog cache
///
/// This used to run `provider_catalog.py` and `validate_config.py` itself, and
/// the app calls it *and* `get_provider_catalog` *and* `get_config` at launch —
/// so a cold start paid for four interpreter launches, two of them the same two
/// scripts, all of them on the main thread. It now reads the same two slots the
/// other commands fill, which is also the honest thing: one process has one
/// answer to "what providers exist" and one to "what configuration is in force",
/// and this is a *consumer* of both rather than a second source for them.
///
/// `async` for the same reason they are: the first read that misses the cache
/// takes seconds, and a synchronous command would spend them on the window.
#[tauri::command]
pub async fn get_setup_status() -> Result<SetupStatus, String> {
    let catalog = match crate::cached(crate::CATALOG_PROVIDER) {
        Some(cached) => cached,
        None => {
            let resolved =
                crate::run_off_thread("Reading the provider catalog", crate::read_provider_catalog)
                    .await?;
            crate::write_catalog_cache(crate::CATALOG_PROVIDER, resolved.clone())?;
            resolved
        }
    };

    let config = match crate::cached(crate::CATALOG_CONFIG) {
        Some(cached) => cached,
        None => {
            let resolved =
                crate::run_off_thread("Reading the effective configuration", crate::read_config)
                    .await?;
            crate::write_catalog_cache(crate::CATALOG_CONFIG, resolved.clone())?;
            resolved
        }
    };

    let values = environment_values(&catalog).await;
    Ok(reduce(&catalog, &config, &values))
}

/// Every credential variable the catalog declares, so one probe answers for all.
///
/// The catalog rather than the active profile, deliberately: the probe is one
/// interpreter launch either way, and a list that covers the whole catalogue
/// cannot fall out of step with the profile the way a narrower one could — a
/// profile switched to another provider would otherwise need a second probe in
/// the same call.
fn credential_env_names(catalog: &Value) -> Vec<String> {
    let mut names = BTreeSet::new();
    let empty = Vec::new();
    let providers = catalog
        .get("providers")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    for provider in providers {
        let key_env = provider
            .get("keyEnv")
            .and_then(Value::as_array)
            .unwrap_or(&empty);
        for name in key_env {
            if let Some(name) = name.as_str().filter(|name| !name.is_empty()) {
                names.insert(name.to_string());
            }
        }
    }
    names.into_iter().collect()
}

/// Ask `agent/.env` what it supplies.
///
/// A failure is not a refusal. It leaves the keyring and this process's
/// environment answering exactly as they did before, so an unreadable `.env`
/// cannot open the gate — and cannot be the thing that closes one either.
///
/// ## Why the answer is cached, and what keeps the cache honest
///
/// The probe is a Python interpreter launch (~400 ms), and this runs behind
/// *every* setup gate — including the one on the wake path, where it sat in
/// front of the first connect on every single wake. The answer depends on
/// exactly two things: which names the catalog declares, and what `agent/.env`
/// currently holds. Both are cheap to re-derive — a `stat` and a comparison —
/// so the fingerprint of the file (modification time and length) is the cache
/// key rather than a timer.
///
/// That matters because a timer would be wrong in both directions: a short TTL
/// re-pays the launch on a wake minutes later, and a long one reports a key the
/// user just added as absent — or removed as present — for as long as it runs.
/// Nothing in this process writes `.env`, so modification time covers every
/// writer there is; an edit made from outside the app invalidates the answer on
/// the next read. A catalog change invalidates it too, because the names are
/// part of the key.
///
/// A *failed* probe is deliberately not cached: a cached failure is a gate that
/// never recovers on its own, for the same reason the catalog cache holds only
/// successes.
async fn environment_values(catalog: &Value) -> EnvironmentValues {
    let names = credential_env_names(catalog);
    if names.is_empty() {
        return EnvironmentValues::default();
    }

    let fingerprint = dotenv_fingerprint();
    if let Some(hit) = cached_presence(&fingerprint, &names) {
        return EnvironmentValues::from_dotenv(hit);
    }

    let for_probe = names.clone();
    match crate::run_off_thread("Reading agent/.env", move || dotenv_presence(for_probe)).await {
        Ok(present) => {
            store_presence(fingerprint, names, &present);
            EnvironmentValues::from_dotenv(present)
        }
        Err(err) => {
            eprintln!("[SAYURI][SETUP] agent/.env presence unavailable: {err}");
            EnvironmentValues::default()
        }
    }
}

/// `(modified, len)` of `agent/.env`, or `None` when it cannot be read.
///
/// `None` doubles as "the file does not exist", which is the common case on a
/// keyring-configured install, and the cache treats both as one fingerprint:
/// a file that *appears* later has a different one, so it is probed for real.
fn dotenv_fingerprint() -> Option<(std::time::SystemTime, u64)> {
    let path = crate::python_env::agent_dir().ok()?.join(".env");
    let meta = std::fs::metadata(path).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

/// One cached presence answer, keyed by the file and names it came from.
struct PresenceSnapshot {
    file: Option<(std::time::SystemTime, u64)>,
    names: Vec<String>,
    present: Vec<String>,
}

static PRESENCE_CACHE: std::sync::OnceLock<std::sync::Mutex<Option<PresenceSnapshot>>> =
    std::sync::OnceLock::new();

/// The cached answer, when the fingerprint and names still match.
///
/// A poisoned lock reads as a miss rather than an error: the consequence is one
/// extra probe, where propagating a panic from a cache would be a setup gate
/// failing because of unrelated code that panicked earlier.
fn cached_presence(
    fingerprint: &Option<(std::time::SystemTime, u64)>,
    names: &[String],
) -> Option<Vec<String>> {
    let guard = PRESENCE_CACHE
        .get_or_init(|| std::sync::Mutex::new(None))
        .lock()
        .ok()?;
    let snapshot = guard.as_ref()?;
    if &snapshot.file == fingerprint && &snapshot.names == names {
        Some(snapshot.present.clone())
    } else {
        None
    }
}

fn store_presence(
    fingerprint: Option<(std::time::SystemTime, u64)>,
    names: Vec<String>,
    present: &[String],
) {
    if let Ok(mut guard) = PRESENCE_CACHE
        .get_or_init(|| std::sync::Mutex::new(None))
        .lock()
    {
        *guard = Some(PresenceSnapshot {
            file: fingerprint,
            names,
            present: present.to_vec(),
        });
    }
}

fn dotenv_presence(names: Vec<String>) -> Result<Vec<String>, String> {
    let args: Vec<&str> = names.iter().map(String::as_str).collect();
    let stdout = crate::python_env::run_agent_script("env_presence.py", &args)?;
    let parsed: Value = serde_json::from_str(&stdout)
        .map_err(|err| format!("The agent/.env presence report was not valid JSON: {err}"))?;
    Ok(parsed
        .get("present")
        .and_then(Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default())
}

/// The part of this that is pure, so the reduction can be reasoned about — and
/// tested — without a Tauri app, a worker, or an interpreter.
fn reduce(catalog: &Value, config: &Value, values: &EnvironmentValues) -> SetupStatus {
    let document = config.get("document").cloned().unwrap_or(Value::Null);
    let source = config
        .get("source")
        .and_then(Value::as_str)
        .unwrap_or("env");

    let mut required_ids: Vec<String> = providers_in_use(&document);
    // LiveKit is not a profile stage -- it is the room every stage meets in --
    // so it is added rather than discovered. Adding it is also what stops the
    // gate from passing on a machine with provider keys but no LiveKit account,
    // which used to be the single most confusing first-run failure.
    if !required_ids.iter().any(|id| id == "livekit") {
        required_ids.push("livekit".to_string());
    }

    let empty = Vec::new();
    let providers = catalog
        .get("providers")
        .and_then(Value::as_array)
        .unwrap_or(&empty);

    let store = OsCredentialStore;
    let mut required = Vec::new();
    for id in &required_ids {
        let Some(entry) = providers
            .iter()
            .find(|entry| entry.get("id").and_then(Value::as_str) == Some(id.as_str()))
        else {
            // A provider the catalog does not know cannot be checked, and cannot
            // be satisfied either. Skipping it would let the gate open for a
            // profile we have no idea how to serve.
            required.push(RequiredCredential {
                id: id.clone(),
                label: id.clone(),
                setup_url: None,
                key_env: Vec::new(),
                key_slots: Vec::new(),
                slots: Vec::new(),
                capabilities: Vec::new(),
                stored: false,
                stored_last4: None,
                in_env: false,
                local: false,
                // A provider the catalog does not know cannot be satisfied, so it
                // is reported as unsatisfied by naming a slot nothing can fill.
                missing: vec![format!("{id}_CREDENTIAL")],
            });
            continue;
        };

        let key_env: Vec<String> = entry
            .get("keyEnv")
            .and_then(Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();
        let key_slots: Vec<SlotInfo> = entry
            .get("keySlots")
            .and_then(Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .filter_map(|slot| {
                        Some(SlotInfo {
                            env: slot.get("env")?.as_str()?.to_string(),
                            label: slot.get("label")?.as_str()?.to_string(),
                            kind: slot
                                .get("kind")
                                .and_then(Value::as_str)
                                .unwrap_or("secret")
                                .to_string(),
                            help: slot
                                .get("help")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let local = entry.get("local").and_then(Value::as_bool).unwrap_or(false);
        let needs_key = entry
            .get("requiresKey")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        // A keyring that is unavailable is not a missing credential. Falling
        // back to the environment check keeps a headless Linux box, which has no
        // Secret Service, usable through `agent/.env` alone.
        //
        // Read per slot. Which of this provider's variables have a value is the
        // only thing the wizard can actually draw, and `secrets_for_worker`
        // reports presence per name so one field's answer is never borrowed for
        // another's. An unavailable keyring reports nothing stored, which makes
        // the row ask again rather than claim a value it cannot see.
        let stored_slots: Vec<String> = store
            .secrets_for_worker(id, &key_env)
            .into_iter()
            .map(|(name, _)| name)
            .collect();

        let slots: Vec<SlotStatus> = key_slots
            .iter()
            .zip(key_env.iter())
            .map(|(slot, name)| {
                let in_env = values.has(name);
                let (stored, stored_last4) = match store.status(id, Some(name.as_str())) {
                    Ok(status) => (status.present, status.last4),
                    Err(_) => (false, None),
                };
                SlotStatus {
                    env: name.clone(),
                    label: slot.label.clone(),
                    kind: slot.kind.clone(),
                    help: slot.help.clone(),
                    stored,
                    stored_last4,
                    in_env,
                }
            })
            .collect();

        // Provider-level "any value at all", for a badge. Derived from the slots
        // so a provider with no declared slots still answers from `stored_slots`.
        let any_stored = !stored_slots.is_empty() || slots.iter().any(SlotStatus::is_satisfied);
        let first_stored_last4 = slots.iter().find_map(|slot| slot.stored_last4.clone());

        let missing: Vec<String> = if local || !needs_key {
            Vec::new()
        } else {
            missing_from_env(&key_env, values)
                .into_iter()
                .filter(|name| !stored_slots.contains(name))
                .collect()
        };

        required.push(RequiredCredential {
            id: id.clone(),
            label: entry
                .get("label")
                .and_then(Value::as_str)
                .unwrap_or(id.as_str())
                .to_string(),
            setup_url: entry
                .get("setupUrl")
                .and_then(Value::as_str)
                .filter(|url| !url.is_empty())
                .map(String::from),
            key_env: key_env.clone(),
            key_slots,
            slots,
            capabilities: entry
                .get("capabilities")
                .and_then(Value::as_array)
                .map(|values| {
                    values
                        .iter()
                        .filter_map(Value::as_str)
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default(),
            stored: any_stored,
            stored_last4: first_stored_last4,
            in_env: present_in_env(&key_env, values),
            // A provider that needs no key is satisfied by existing. `local` is
            // the catalog's own claim, and `requiresKey` is the consequence.
            local: local || !needs_key,
            missing,
        });
    }

    let diagnostics = config
        .get("diagnostics")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let blocking: Vec<String> = diagnostics
        .iter()
        .filter(|entry| entry.get("severity").and_then(Value::as_str) == Some("error"))
        .map(|entry| {
            let message = entry
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("The configuration is not valid.");
            match entry
                .get("hint")
                .and_then(Value::as_str)
                .filter(|hint| !hint.is_empty())
            {
                Some(hint) => format!("{message} {hint}"),
                None => message.to_string(),
            }
        })
        .collect();

    let missing: Vec<&RequiredCredential> = required
        .iter()
        .filter(|item| !item.is_satisfied())
        .collect();
    let ready = missing.is_empty() && blocking.is_empty();

    SetupStatus {
        required,
        ready,
        active_profile: document
            .get("activeProfileId")
            .and_then(Value::as_str)
            .map(String::from),
        configured_in_app: source == "ui",
        blocking,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_local_provider_is_satisfied_by_existing() {
        // Silero runs on-device. Asking the keyring to store an empty string for
        // it would make onboarding look permanently incomplete.
        let item = RequiredCredential {
            id: "silero".into(),
            label: "Silero".into(),
            setup_url: None,
            key_env: vec![],
            key_slots: vec![],
            slots: vec![],
            capabilities: vec!["vad".into()],
            stored: false,
            stored_last4: None,
            in_env: false,
            local: true,
            missing: vec![],
        };
        assert!(item.is_satisfied());
    }

    fn slot(env: &str, stored: bool, in_env: bool) -> SlotStatus {
        SlotStatus {
            env: env.into(),
            label: env.into(),
            kind: "secret".into(),
            help: String::new(),
            stored,
            stored_last4: stored.then(|| "3f2a".to_string()),
            in_env,
        }
    }

    fn groq(stored: bool, in_env: bool) -> RequiredCredential {
        let key_env = vec!["GROQ_API_KEY".to_string()];
        let missing = if stored || in_env {
            vec![]
        } else {
            key_env.clone()
        };
        RequiredCredential {
            id: "groq".into(),
            label: "Groq".into(),
            setup_url: None,
            key_env,
            key_slots: vec![],
            slots: vec![slot("GROQ_API_KEY", stored, in_env)],
            capabilities: vec!["stt".into(), "llm".into()],
            stored,
            stored_last4: None,
            in_env,
            local: false,
            missing,
        }
    }

    #[test]
    fn a_keyring_credential_or_an_environment_one_both_satisfy() {
        assert!(!groq(false, false).is_satisfied());
        assert!(groq(true, false).is_satisfied());
        assert!(groq(false, true).is_satisfied());
    }

    /// The regression test for the gate that said "ready" for a broken LiveKit.
    #[test]
    fn a_three_value_provider_needs_all_three() {
        let livekit = |stored: &[&str]| {
            let names = [
                "LIVEKIT_URL".to_string(),
                "LIVEKIT_API_KEY".to_string(),
                "LIVEKIT_API_SECRET".to_string(),
            ];
            RequiredCredential {
                id: "livekit".into(),
                label: "LiveKit".into(),
                setup_url: Some("https://cloud.livekit.io/".into()),
                key_env: names.to_vec(),
                key_slots: vec![],
                slots: names
                    .iter()
                    .map(|name| slot(name, stored.contains(&name.as_str()), false))
                    .collect(),
                capabilities: vec!["transport".into()],
                stored: !stored.is_empty(),
                stored_last4: None,
                in_env: false,
                local: false,
                missing: names
                    .iter()
                    .filter(|name| !stored.contains(&name.as_str()))
                    .cloned()
                    .collect(),
            }
        };

        // One value is what the old single-slot field could hold, and it is not
        // a credential LiveKit can use.
        assert!(!livekit(&["LIVEKIT_API_KEY"]).is_satisfied());
        assert!(!livekit(&["LIVEKIT_URL", "LIVEKIT_API_KEY"]).is_satisfied());
        // All three is the only satisfied state.
        assert!(livekit(&["LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"]).is_satisfied());
    }

    /// The bug behind "it saved all three even though two were empty".
    ///
    /// Provider-level `stored` is a *badge* signal, and it is true the moment any
    /// one variable lands. A wizard that used it to decide whether the credential
    /// was done -- or to label the button "Replace" -- would call a one-third
    /// LiveKit credential complete, and reopening it would show three blanks with
    /// nothing to suggest otherwise. `is_satisfied` must stay the per-slot answer.
    #[test]
    fn any_stored_slot_does_not_make_the_whole_credential_satisfied() {
        let names = [
            "LIVEKIT_URL".to_string(),
            "LIVEKIT_API_KEY".to_string(),
            "LIVEKIT_API_SECRET".to_string(),
        ];
        let only_url: Vec<&str> = vec!["LIVEKIT_URL"];
        let item = RequiredCredential {
            id: "livekit".into(),
            label: "LiveKit".into(),
            setup_url: None,
            key_env: names.to_vec(),
            key_slots: vec![],
            slots: names
                .iter()
                .map(|name| slot(name, only_url.contains(&name.as_str()), false))
                .collect(),
            capabilities: vec!["transport".into()],
            // What a badge wants to know: is there anything at all?
            stored: true,
            stored_last4: Some("3f2a".into()),
            in_env: false,
            local: false,
            missing: vec![
                "LIVEKIT_API_KEY".to_string(),
                "LIVEKIT_API_SECRET".to_string(),
            ],
        };

        assert!(item.stored, "a badge should still see the one stored slot");
        assert!(
            !item.is_satisfied(),
            "two of three values is not a credential LiveKit can use"
        );
        // And the wizard can say which two are still owed, by name.
        assert_eq!(item.missing.len(), 2);
        assert!(
            item.slots[0].is_satisfied(),
            "the URL is the one that landed"
        );
        assert!(!item.slots[1].is_satisfied());
        assert!(!item.slots[2].is_satisfied());
    }

    /// An environment value satisfies its own variable, and nobody else's.
    #[test]
    fn an_environment_value_answers_for_its_own_slot_only() {
        let name = "LUMINE_TEST_SLOT_ENV".to_string();
        env::set_var(&name, "value");
        let others = ["LUMINE_TEST_SLOT_OTHER_A", "LUMINE_TEST_SLOT_OTHER_B"];
        let slots: Vec<SlotStatus> = std::iter::once(name.clone())
            .chain(others.iter().map(|s| s.to_string()))
            .map(|env_name| {
                let in_env = env::var_os(&env_name).is_some_and(|value| !value.is_empty());
                slot(&env_name, false, in_env)
            })
            .collect();
        env::remove_var(&name);

        assert!(slots[0].is_satisfied());
        assert!(!slots[1].is_satisfied());
        assert!(!slots[2].is_satisfied());
    }

    #[test]
    fn the_names_left_out_are_the_ones_the_user_still_has_to_enter() {
        // The wizard needs to say which field is empty, not just that one is.
        let names = ["A", "B", "C"];
        let missing: Vec<String> = names
            .iter()
            .filter(|name| !["A", "C"].contains(name))
            .map(|name| name.to_string())
            .collect();
        assert_eq!(missing, vec!["B".to_string()]);
    }

    #[test]
    fn both_profile_shapes_contribute_their_providers() {
        let realtime = serde_json::json!({
            "activeProfileId": "realtime",
            "profiles": [{
                "id": "realtime",
                "kind": "realtime",
                "realtime": {
                    "provider": "google",
                    "output": { "mode": "custom_tts", "tts": { "provider": "cartesia", "model": "sonic-3" } }
                }
            }]
        });
        let ids = providers_in_use(&realtime);
        assert_eq!(ids, vec!["cartesia", "google"]);

        let pipeline = serde_json::json!({
            "activeProfileId": "cascade",
            "profiles": [{
                "id": "cascade",
                "kind": "pipeline",
                "pipeline": {
                    "stt": { "provider": "groq" },
                    "llm": { "provider": "groq" },
                    "tts": { "provider": "cartesia" },
                    "vad": { "provider": "silero" }
                }
            }]
        });
        assert_eq!(
            providers_in_use(&pipeline),
            vec!["cartesia", "groq", "silero"]
        );
    }

    #[test]
    fn an_unknown_active_profile_yields_nothing_rather_than_guessing() {
        // A dangling id must not silently fall back to "every provider", which
        // would make onboarding demand credentials nothing uses.
        let document = serde_json::json!({
            "activeProfileId": "missing",
            "profiles": [{ "id": "other", "kind": "pipeline", "pipeline": { "llm": { "provider": "groq" } } }]
        });
        assert!(providers_in_use(&document).is_empty());
    }

    #[test]
    fn an_empty_environment_variable_does_not_count_as_a_credential() {
        // `CARTESIA_API_KEY=` in a `.env` file parses to an empty string. Treating
        // that as present is how a machine ends up "configured" and then 401s.
        let name = "LUMINE_TEST_EMPTY_KEY".to_string();
        let none = EnvironmentValues::default();
        env::set_var(&name, "");
        assert!(!present_in_env(std::slice::from_ref(&name), &none));
        env::remove_var(&name);
        assert!(!present_in_env(std::slice::from_ref(&name), &none));
    }

    /// The regression test for the gate that could not see `agent/.env`.
    ///
    /// `agent.py` loads that file inside the child, so this process's environment
    /// never held the keys — and an `env-realtime` profile, whose keys live only
    /// there, was refused before a room was ever created.
    #[test]
    fn a_value_in_agent_dotenv_answers_for_its_own_slot_only() {
        let names = vec!["LUMINE_TEST_DOTENV_KEY".to_string()];
        let other = "LUMINE_TEST_DOTENV_OTHER";
        assert!(!present_in_env(&names, &EnvironmentValues::default()));

        let from_dotenv = EnvironmentValues::from_dotenv(names.clone());
        assert!(
            present_in_env(&names, &from_dotenv),
            "a key that lives only in agent/.env is a key the worker can use"
        );
        assert!(missing_from_env(&names, &from_dotenv).is_empty());
        assert!(
            !present_in_env(&[other.to_string()], &from_dotenv),
            "one provider's value must not answer for another variable"
        );
    }
}
