use std::sync::atomic::{AtomicBool, Ordering};

use tauri::Emitter;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder,
};

use crate::lifecycle::{CompanionState, Lifecycle, LifecycleTransition};

pub fn create_dashboard(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        return reveal(&window);
    }

    let app_clone = app.clone();
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Sayuri")
        .inner_size(1280.0, 820.0)
        .min_inner_size(940.0, 600.0)
        // Built hidden and revealed by the first page load. A window created
        // visible is on screen before its WebView2 surface has anything to
        // draw, and on Windows that surface is the window's own black
        // background -- the reported "the first start of the main window is
        // black, and closing it and opening it from the tray fixes it", which
        // is the same window a second time, created after the webview
        // environment already exists.
        .visible(false)
        .on_page_load(|window, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                let _ = reveal(&window);
            }
        })
        .build()
        .map_err(|err| err.to_string())?;

    // The deadline that makes it safe to be this lazy: a page that never loads
    // must still leave a window the user can see and close, so `reveal` is also
    // called by a timer. Whichever runs first wins, and `reveal` is idempotent.
    let deadline = window.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(8));
        if !deadline.is_visible().unwrap_or(true) {
            let _ = reveal(&deadline);
        }
    });

    // Closing the dashboard puts the companion to sleep so the voice session
    // does not keep running behind a tray icon the user never opens. Closing
    // the window is not quitting — the app stays resident — but the session
    // ends because nobody is looking at it.
    //
    // Minimising is the other half of that contract, and it used to do nothing:
    // the window collapsed to the taskbar and the tray's "Open Sayu" could not
    // bring it back any larger, because a minimised window stays minimised. It
    // now hides to the tray (the session keeps running, which is the point of
    // minimising rather than closing) and the tray restores it.
    let minimized_window = window.clone();
    window.on_window_event(move |event| {
        match event {
            tauri::WindowEvent::CloseRequested { .. } => {
                let _ = crate::do_sleep_companion(app_clone.clone(), Some("user_action".to_string()));
            }
            tauri::WindowEvent::Resized(_) => {
                // There is no `Minimized` event in Tauri 2; on Windows a minimise
                // arrives as a resize, and asking the window is the reliable
                // test rather than inferring it from the size.
                if minimized_window.is_minimized().unwrap_or(false) {
                    let _ = minimized_window.hide();
                }
            }
            _ => {}
        }
    });

    Ok(())
}

/// Put the dashboard on screen, restoring it if it was collapsed first.
///
/// Used by every path that shows the window: the first page load, the deadline
/// behind it, and the tray. Showing without restoring leaves a window that was
/// minimised to the tray with its minimised flag still set, which is how "Open
/// Sayu" used to put the taskbar entry back and nothing else.
fn reveal(window: &tauri::WebviewWindow) -> Result<(), String> {
    let _ = window.unminimize();
    window.show().map_err(|err| err.to_string())?;
    window.set_focus().map_err(|err| err.to_string())?;
    Ok(())
}

pub fn create_island(app: &AppHandle) -> Result<(), String> {
    if app.get_webview_window("island").is_some() {
        return Ok(());
    }

    // The capsule's resting frame: 340x58 of pill plus the gutter the page keeps
    // around it (12px a side, 10px top and bottom). The webview resizes this
    // window to whatever the card currently is, so the native frame is never a
    // transparent strip sitting over somebody else's desktop swallowing clicks.
    // This is only the size it starts at, before the first render reports back.
    let window = WebviewWindowBuilder::new(app, "island", WebviewUrl::App("island.html".into()))
        .title("Sayu")
        .inner_size(364.0, 78.0)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .transparent(true)
        .resizable(false)
        .visible(false)
        .focused(false)
        .focusable(false)
        .build()
        .map_err(|err| err.to_string())?;

    // The island is positioned from the *primary monitor's* size, so anything
    // that changes that size or its scale leaves the window where the old
    // numbers put it -- either off-centre, or half off the edge of a display
    // that shrank. `show_island` repositions on every show, which covers a
    // layout change that happened while she was asleep; this covers one that
    // happens while she is on screen, because a DPI change arrives at the
    // window itself even when nothing in this process asked for it.
    let repositioned = window.clone();
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::ScaleFactorChanged { .. }) {
            if let Err(err) = position_island(&repositioned) {
                eprintln!("[ISLAND] could not reposition after a scale change: {err}");
            }
        }
    });
    Ok(())
}

fn position_island(window: &tauri::WebviewWindow) -> Result<(), String> {
    if let Some(monitor) = window.primary_monitor().map_err(|err| err.to_string())? {
        let scale = monitor.scale_factor();
        let monitor_position = monitor.position();
        let monitor_size = monitor.size();
        // The window's *own* width, not a constant. The island resizes itself
        // between the pill and the card, and a centred position computed from a
        // hardcoded 480 put the card 58px off-centre the moment it grew.
        let width = window
            .outer_size()
            .map(|size| size.width as i32)
            .unwrap_or_else(|_| (364.0 * scale).round() as i32);
        let top_margin = (12.0 * scale).round() as i32;
        window
            .set_position(PhysicalPosition::new(
                monitor_position.x + (monitor_size.width as i32 - width) / 2,
                monitor_position.y + top_margin,
            ))
            .map_err(|err| err.to_string())?;
    }
    Ok(())
}

pub fn show_island(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("island") {
        position_island(&window)?;
        window.set_focusable(false).map_err(|err| err.to_string())?;
        window.show().map_err(|err| err.to_string())?;
    }
    Ok(())
}

pub fn toggle_island(app: &AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("island")
        .ok_or_else(|| "The island window is not available.".to_string())?;
    if window.is_visible().map_err(|err| err.to_string())? {
        window.hide().map_err(|err| err.to_string())
    } else {
        show_island(app)?;
        app.emit("island_manual_opened", ())
            .map_err(|err| err.to_string())
    }
}

pub fn hide_island(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("island") {
        window.hide().map_err(|err| err.to_string())?;
    }
    Ok(())
}

pub fn publish_transition(
    app: &AppHandle,
    lifecycle: &mut Lifecycle,
    state: crate::lifecycle::Intent,
) -> Option<LifecycleTransition> {
    let transition = lifecycle.apply(state);
    if let Some(ref transition) = transition {
        app.emit("lifecycle_state", transition).ok();
        match transition.to {
            CompanionState::Sleeping => {
                hide_island(app).ok();
            }
            CompanionState::Waking
            | CompanionState::Listening
            | CompanionState::Thinking
            | CompanionState::Executing
            | CompanionState::Speaking
            | CompanionState::Idle
            | CompanionState::Error => {
                show_island(app).ok();
            }
        }
    }
    transition
}

/// The causes ADR-0008 #6 allows on an `idle_transition` record.
///
/// A closed list rather than any string the caller likes: the record exists to
/// answer "why did she stop listening?", and an open vocabulary answers that
/// with whatever happened to be typed. An unrecognised cause is *not* recorded
/// as one of these -- but the sleep it accompanied still happens, because a
/// missing explanation must never be what keeps her awake.
pub const IDLE_CAUSES: [&str; 4] = ["timeout", "spoken_command", "user_action", "room_teardown"];

/// The two ways the clock stops without her sleeping.
pub const IDLE_CLOCK_ACTIONS: [&str; 2] = ["suspended", "resumed"];

/// Why the idle timer fired, or why it is not running (plan W7.2).
///
/// Three actions, and the difference between them is the whole question:
///
/// - `fired` -- the quiet period elapsed and she went to sleep. Carries `cause`.
/// - `suspended` -- the clock is held while something is still outstanding.
///   Carries `reason`.
/// - `resumed` -- the outstanding thing finished and the clock runs again.
///
/// Emitted beside `lifecycle_state` rather than on the worker's stream,
/// because the clock is the *runtime's* and the worker is not running while it
/// ticks (ADR-0008: "the timeout belongs to the runtime, above the worker").
///
/// Printed as well as emitted. `lifecycle_state` has the island for a listener;
/// this record's entire purpose is to be readable *after the fact*, when
/// nobody was listening and the only thing left is the process log -- which is
/// where `[WAKE]` and `[ISLAND]` already live.
pub fn publish_idle_transition(app: &AppHandle, payload: serde_json::Value) {
    eprintln!("[IDLE] {payload}");
    app.emit("idle_transition", payload).ok();
}

/// The island's quiet clock suspended or resumed (plan W7.1/W7.2).
///
/// The clock lives in the island, because only the island sees an approval
/// arrive and a tool record land; the *record* lives here so that one process
/// writes every `idle_transition`. It changes no state -- the island owns the
/// timer -- it only reports what the timer is doing.
pub fn publish_idle_clock(
    app: &AppHandle,
    action: &str,
    reason: Option<&str>,
) -> Result<(), String> {
    if !IDLE_CLOCK_ACTIONS.contains(&action) {
        return Err(format!("Unknown idle clock action: {action}"));
    }
    let mut payload = serde_json::Map::new();
    payload.insert(
        "action".to_string(),
        serde_json::Value::String(action.to_string()),
    );
    if let Some(reason) = reason {
        payload.insert("reason".to_string(), serde_json::Value::String(reason.to_string()));
    }
    publish_idle_transition(app, serde_json::Value::Object(payload));
    Ok(())
}

pub fn install_tray(app: &AppHandle) -> Result<(), String> {
    let open = MenuItem::with_id(app, "open", "Open Sayu", true, None::<&str>)
        .map_err(|err| err.to_string())?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)
        .map_err(|err| err.to_string())?;
    let menu = Menu::with_items(app, &[&open, &quit]).map_err(|err| err.to_string())?;

    TrayIconBuilder::new()
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => {
                let _ = create_dashboard(app);
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .build(app)
        .map_err(|err| err.to_string())?;
    Ok(())
}

pub fn set_autostart(enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::env;
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (key, _) = hkcu
            .create_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Run")
            .map_err(|err| err.to_string())?;
        if enabled {
            let exe = env::current_exe().map_err(|err| err.to_string())?;
            let exe = exe.to_string_lossy().replace('"', "");
            key.set_value("Sayu", &format!("\"{}\"", exe))
                .map_err(|err| err.to_string())?;
        } else {
            let _: Result<(), _> = key.delete_value("Sayu");
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = enabled;
        Ok(())
    }
}

/// Whether the saved document asks Sayu to start with Windows.
///
/// Read from `lifecycle.autostart`, which ships `off`: an always-on companion
/// has to be started by the system to be any use after a reboot, but a program
/// that adds itself to the login list without being asked is a hijack rather
/// than a feature, and the same switch has to be able to undo it.
pub(crate) fn autostart_requested(app: &AppHandle) -> Result<bool, String> {
    let app_data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|err| format!("Could not resolve the settings directory: {err}"))?;
    let path = crate::settings_store::config_path(&app_data_dir);
    let document = crate::settings_store::load(&path).map_err(|err| err.to_string())?;

    Ok(document
        .as_ref()
        .and_then(|document| document.get("lifecycle"))
        .and_then(|lifecycle| lifecycle.get("autostart"))
        .and_then(serde_json::Value::as_str)
        == Some("on"))
}

/// Bring up everything the resident runtime owns: tray, island, login entry.
///
/// The login entry follows the document rather than the launch. It used to be
/// `set_autostart(true)` called unconditionally here, so *every* start of the
/// app wrote `HKCU\...\Run\Sayu` — a program registering itself to start with
/// Windows on its first run, with no switch anywhere in the product to take it
/// back out. Plan W1.1 wants the entry; consent is what makes it an entry.
pub fn configure_resident(app: &AppHandle) -> Result<(), String> {
    install_tray(app)?;
    create_island(app)?;
    set_autostart(autostart_requested(app)?)?;
    Ok(())
}

pub static WAKE_SUPPRESSION: AtomicBool = AtomicBool::new(false);

/// Why the detector is currently muted.
///
/// A second value rather than a comment on the flag: ADR-0009's minimum
/// viable set asks for a `suppression` record that carries the reason, so a
/// wake that did *not* happen is explainable from the log instead of being
/// read as a dead microphone.
static SUPPRESSION_REASON: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());

pub fn is_wake_suppressed() -> bool {
    WAKE_SUPPRESSION.load(Ordering::Relaxed)
}

/// The reason suppression was last set with, or `""` when not suppressed.
pub fn wake_suppression_reason() -> String {
    SUPPRESSION_REASON
        .lock()
        .map(|reason| reason.clone())
        .unwrap_or_default()
}

/// Mute or unmute the wake detector, recording why.
///
/// Emits `suppression {suppressed, reason}` **only on a real flip**. The
/// voice path asks on every state change it makes, and a record per call
/// would bury the two that matter under a stream of identical ones; a repeat
/// with a different reason still updates the stored reason, because the next
/// reader of the log is asking "why is she quiet *now*".
pub fn set_wake_suppressed(app: &AppHandle, suppressed: bool, reason: &str) {
    let flipped = WAKE_SUPPRESSION.swap(suppressed, Ordering::SeqCst) != suppressed;
    let mut reason_changed = false;
    if let Ok(mut stored) = SUPPRESSION_REASON.lock() {
        let next = if suppressed {
            reason.to_string()
        } else {
            String::new()
        };
        reason_changed = *stored != next;
        *stored = next;
    }
    if flipped || reason_changed {
        write_suppression_status(app, suppressed, reason);
    }
    if flipped {
        let _ = app.emit(
            "suppression",
            serde_json::json!({ "suppressed": suppressed, "reason": reason }),
        );
    }
}

/// The gate's on-disk mirror, for readers that are not the app.
///
/// `suppression` is emitted on the Tauri bus, and only the app's own webviews
/// can hear that. The CLI probe that tunes the wake engine
/// (`agent/wake_probe.py`) runs outside the process, and "was the detector
/// muted while I measured?" is the one question that decides whether a miss
/// belongs to the engine or to the gate — so the gate is mirrored to one small
/// file beside the settings document.
///
/// A state, not a history: written when the gate flips or its reason changes,
/// never on a redundant call. A reader treats a missing, unparseable or stale
/// file as *unknown* rather than as "not muted", because "the app is not
/// running" and "she is listening" are different claims and only one of them
/// can be inferred from an absence.
pub fn suppression_status_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path()
        .app_local_data_dir()
        .ok()
        .map(|dir| dir.join("wake-suppression.json"))
}

fn write_suppression_status(app: &AppHandle, suppressed: bool, reason: &str) {
    let Some(path) = suppression_status_path(app) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let updated_at_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0);
    let payload = serde_json::json!({
        "suppressed": suppressed,
        "reason": reason,
        "updatedAtMs": updated_at_ms,
    });
    let _ = std::fs::write(&path, payload.to_string());
}
