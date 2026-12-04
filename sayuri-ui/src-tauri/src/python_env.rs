//! Shared resolution of the Python interpreter and the `agent/` directory.
//!
//! `lib.rs` already resolves Python inline in three places and `agent_manager.rs`
//! in a fourth. Rather than add a fifth copy for the new commands, this module is
//! the single place new code should call.
//!
//! Consolidating the existing three call sites onto this helper is deliberately
//! left as a follow-up: those commands are on the working voice path, and
//! Phase 1 must not put them at risk.

use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// Apply the Windows flags that keep a background Python child from opening a
/// console window. A no-op on other platforms.
///
/// ## `CREATE_NEW_PROCESS_GROUP` must not be here, and it used to be
///
/// It froze every child this app spawned. **Measured on this machine**, spawning
/// a real interpreter with each combination and requiring it to answer:
///
/// | flags | child |
/// | --- | --- |
/// | *(none)* | runs, 0.20 s |
/// | `CREATE_NO_WINDOW` | runs, 0.21 s |
/// | `CREATE_NEW_PROCESS_GROUP` | **never runs** |
/// | `CREATE_NO_WINDOW \| CREATE_NEW_PROCESS_GROUP` | **never runs** |
///
/// "Never runs" is literal: the process exists, holds one thread, burns no CPU,
/// and executes no line of the script it was given — `provider_catalog.py`
/// wrote no stdout and never created the file its first statement writes, for
/// as long as it was left alone. Five of five attempts hung, and the same run
/// without the flag finished in a fifth of a second.
///
/// This is the whole of "the setup check did not answer" and of a worker that
/// would not start: every helper and the worker itself come through this
/// function, so a frozen child meant a helper that never returned and a
/// `start_agent` that never saw a process. [`run_bounded`] already recorded the
/// symptom as five helpers that "sat suspended with zero loaded modules" -- that
/// was this flag, and its deadline only turned the hang into a sentence.
///
/// It was here for one reason: a Ctrl+Break in a developer terminal cannot reach
/// a worker meant to outlive it. That convenience is genuinely lost, and it is
/// not worth a child that never runs. Nothing about the window depends on it --
/// the table below shows `CREATE_NO_WINDOW` alone suppressing the window, which
/// is the only thing this function exists to do.
///
/// ## `DETACHED_PROCESS` must not be here, and it used to be
///
/// It reads like the stronger version of "no window", and it is the opposite
/// one on a machine whose default terminal application is Windows Terminal.
/// Measured on this machine by creating children from a console-less parent and
/// enumerating visible windows:
///
/// | flags | window |
/// | --- | --- |
/// | *(none)* | yes |
/// | `CREATE_NO_WINDOW` | **no** |
/// | `DETACHED_PROCESS` | yes |
/// | `CREATE_NO_WINDOW \| DETACHED_PROCESS` | yes |
///
/// The window is a Windows Terminal one titled with the interpreter's own path
/// (`G:\Project\Sayuri\.venv\Scripts\python.exe`) -- exactly the "CMD window"
/// that appeared on every tool read, every settings save and every worker
/// start, because the app ships as a GUI-subsystem process with no console to
/// inherit. Every spawn path here asked for the last row.
///
/// `DETACHED_PROCESS` was only ever there for "does not inherit the parent's
/// console", and a parent with no console has nothing to inherit.
#[cfg(target_os = "windows")]
pub fn no_window_flags(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    command.creation_flags(0x08000000);
}

#[cfg(not(target_os = "windows"))]
pub fn no_window_flags(_command: &mut Command) {
    // Non-Windows platforms don't have console-window suppression.
}

/// Where a packaged build keeps its sidecar, once [`init`] has found it.
///
/// ## Why this is not `env!("CARGO_MANIFEST_DIR")` alone
///
/// That macro bakes the *build machine's* source path into the binary. A
/// development build runs beside the repository and resolves, and a packaged
/// build on somebody else's computer resolves to a path that has never existed
/// there — so every helper failed with "could not resolve the project root" on
/// exactly the installs that matter. The bundle is now staged into the Tauri
/// resource directory by `scripts/build-agent-bundle.mjs`, and this records
/// where the running app found it.
static BUNDLED_ROOT: OnceLock<Option<PathBuf>> = OnceLock::new();

/// Locate the bundled sidecar for this app instance, if this is a packaged
/// build. Called once from `lib.rs` setup before any command can run.
///
/// The candidate list is deliberately short and explicit. Tauri's resource
/// directory is the install directory on Windows and the app bundle's Resources
/// folder on macOS; the executable's own folder is checked as well because some
/// installers stage resources beside the binary rather than in a subfolder.
pub fn init(app: &tauri::AppHandle) {
    use tauri::Manager;

    // A development build runs the agent directory it was built beside, always.
    //
    // The bundle is a release artifact: `scripts/build-agent-bundle.mjs` copies
    // a snapshot of `agent/` and a frozen interpreter into `resources/`, and a
    // packaging run leaves one behind in `target/debug`. Preferring it here made
    // a debug binary run that snapshot -- stale Python source, and **no
    // `agent/.env`**, because credentials are deliberately excluded from the
    // bundle. The visible symptom was a room that connected and then sat silent:
    // the active profile is `env-realtime`, its `GOOGLE_API_KEY` lives only in
    // `.env`, and so the Gemini Live session could not be built at all.
    //
    // The same rule keeps `cargo run` honest: editing `agent/` changes what the
    // app runs, which is the whole point of running a debug build.
    if cfg!(debug_assertions) {
        let _ = BUNDLED_ROOT.set(None);
        return;
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(resource) = app.path().resource_dir() {
        candidates.push(resource.join("resources"));
        candidates.push(resource);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("resources"));
            candidates.push(dir.to_path_buf());
        }
    }

    let found = candidates
        .into_iter()
        .find(|root| root.join("agent").join("agent.py").is_file() && bundled_python(root).is_file())
        .map(python_path);
    if let Some(root) = &found {
        eprintln!("[SAYURI][BUNDLE] using sidecar at {}", root.display());
    }
    // Ignore a second init: the first answer belongs to the process lifetime,
    // and a later one cannot be better.
    let _ = BUNDLED_ROOT.set(found);
}

/// The sidecar root, or `None` in a development build.
///
/// Always `None` under `debug_assertions`; see [`init`] for why a debug build
/// must not adopt the generated bundle.
pub fn bundled_root() -> Option<PathBuf> {
    BUNDLED_ROOT.get().cloned().flatten()
}

/// A path Python is able to open.
///
/// **`canonicalize` returns a verbatim path on Windows (`\\?\G:\…`), and
/// Python cannot open one.** Measured on this machine:
///
/// ```text
/// python.exe "\\?\G:\Project\Sayuri\agent\validate_config.py" --describe
///   -> exit 2, "can't open file 'G:\\?\\G:\\Project\\…': [Errno 22] Invalid argument"
/// python.exe  "G:\Project\Sayuri\agent\validate_config.py"  --describe
///   -> exit 0, the configuration printed
/// ```
///
/// Every Python child the app starts is addressed this way — the provider
/// catalog, the saved configuration, the tool list, the LiveKit token, the
/// worker itself — so a verbatim root makes all of them exit immediately, and
/// the dashboard waits on answers that were never produced: "Loading the AI
/// configuration…", "Asking the agent what it can do…", a voice session stuck
/// connecting, at the same time and with nothing in the UI to say why.
///
/// The prefix is only about long paths, and a verbatim path Python refuses is
/// worse than an ordinary one that is too long: the ordinariness is restored
/// here, in the single place the root is produced.
fn python_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return PathBuf::from(rest.to_string());
        }
    }
    let _ = &path;
    path
}

/// Repository root, derived from this crate's location, or the bundle root.
pub fn project_root() -> Result<PathBuf, String> {
    if let Some(root) = bundled_root() {
        return Ok(root);
    }
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .canonicalize()
        .map_err(|err| format!("Could not resolve the project root: {err}"))?;
    Ok(python_path(root))
}

/// The `agent/` directory, where the Python helpers and the worker live.
pub fn agent_dir() -> Result<PathBuf, String> {
    Ok(project_root()?.join("agent"))
}

/// The interpreter inside a bundle root.
fn bundled_python(root: &std::path::Path) -> PathBuf {
    if cfg!(windows) {
        root.join("runtime")
            .join("python")
            .join("python.exe")
    } else {
        root.join("runtime").join("python").join("bin").join("python")
    }
}

/// Environment every Python child needs when it is running out of a bundle.
///
/// - `PLAYWRIGHT_BROWSERS_PATH` names the Chromium the bundler installed beside
///   the runtime. Without it Playwright looks in the user's roaming profile,
///   where a released install has never downloaded anything.
/// - `PYTHONNOUSERSITE` keeps the child from importing packages out of the
///   *user's* Python installation. The whole point of the bundle is that it does
///   not depend on whatever is installed on the machine.
/// - `PYTHONUTF8` keeps a Windows console code page from turning a Bengali title
///   into mojibake on its way to the browser.
pub fn child_runtime_env() -> Vec<(String, String)> {
    let mut values = Vec::new();
    if let Some(root) = bundled_root() {
        values.push(("PYTHONNOUSERSITE".to_string(), "1".to_string()));
        values.push(("PYTHONUTF8".to_string(), "1".to_string()));
        let browsers = root.join("ms-playwright");
        if browsers.is_dir() {
            values.push((
                "PLAYWRIGHT_BROWSERS_PATH".to_string(),
                browsers.to_string_lossy().to_string(),
            ));
        }
    }
    values
}

/// The environment values interpreter resolution consults.
///
/// Grouped into a struct so the resolution order can be tested without mutating
/// process-global environment variables, which race under parallel `cargo test`.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct PythonEnv {
    pub explicit: Option<String>,
    pub venv: Option<String>,
}

impl PythonEnv {
    fn from_process() -> Self {
        let read = |name: &str| {
            std::env::var(name)
                .ok()
                .filter(|value| !value.trim().is_empty())
        };
        Self {
            explicit: read("SAYURI_PYTHON_BIN").or_else(|| read("LUMINE_PYTHON_BIN")),
            venv: read("VIRTUAL_ENV"),
        }
    }
}

fn venv_interpreter(venv: &str) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(venv).join("Scripts").join("python.exe")
    } else {
        PathBuf::from(venv).join("bin").join("python")
    }
}

fn dev_venv_interpreter(root: &std::path::Path) -> PathBuf {
    if cfg!(windows) {
        root.join(".venv").join("Scripts").join("python.exe")
    } else {
        root.join(".venv").join("bin").join("python")
    }
}

/// Resolve the Python interpreter, in the documented order.
pub fn python_bin() -> Result<String, String> {
    resolve_python(&PythonEnv::from_process())
}

fn resolve_python(env: &PythonEnv) -> Result<String, String> {
    if let Some(explicit) = &env.explicit {
        return Ok(explicit.clone());
    }

    // The bundle outranks a venv on purpose. A released install has no venv, and
    // a machine that happens to have VIRTUAL_ENV set (a terminal, an IDE) must
    // not pull the worker into an unrelated environment.
    if let Some(root) = bundled_root() {
        let bundled = bundled_python(&root);
        if bundled.exists() {
            return Ok(bundled.to_string_lossy().to_string());
        }
    }

    if let Some(venv) = &env.venv {
        let candidate = venv_interpreter(venv);
        if candidate.exists() {
            return Ok(candidate.to_string_lossy().to_string());
        }
    }

    let root = project_root()?;
    let bundled = dev_venv_interpreter(&root);
    if bundled.exists() {
        return Ok(bundled.to_string_lossy().to_string());
    }

    for candidate in ["python", "python3"] {
        // The probe itself is a spawn, and it is the one that happens while the
        // app has nothing else to show -- so it gets the same suppression as
        // every other child rather than a window on a machine that has no venv.
        let mut probe = Command::new(candidate);
        probe
            .arg("--version")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        no_window_flags(&mut probe);
        if probe.status().map(|status| status.success()).unwrap_or(false) {
            return Ok(candidate.to_string());
        }
    }

    Err(
        "Could not resolve a Python interpreter. Set LUMINE_PYTHON_BIN or activate a venv."
            .to_string(),
    )
}

/// Run a script from `agent/` and return its stdout.
///
/// Used by the settings commands to ask the worker side for data it owns, such as
/// the provider catalog, instead of duplicating that knowledge in Rust.
pub fn run_agent_script(script: &str, args: &[&str]) -> Result<String, String> {
    run_agent_script_with_env(script, args, &[])
}

/// How long a helper script may run before it is killed.
///
/// The helpers are all short, but "short" is a property of the machine and the
/// library it is importing, not of the code. A cold `python agent/tool_catalog.py`
/// pays for importing `livekit-agents` before it prints anything, which is about
/// six seconds on an ordinary install and rather longer on a cold spinning disk
/// or a first run with antivirus scanning every `.pyd`.
///
/// Without a deadline a helper that never exits is indistinguishable from one
/// that is slow, and the difference matters: a slow helper eventually answers,
/// while a hung one takes the window's "not responding" state with it and offers
/// no way back except killing the app. So the wait is bounded, and the timeout is
/// reported as a timeout rather than as a failure the user has to decode.
///
/// Well above the worst legitimate case, because the failure this guards against
/// is a hang and the cost of being generous is only that a genuinely dead
/// interpreter takes this long to be noticed.
const HELPER_TIMEOUT: Duration = Duration::from_secs(45);

/// The poll interval while waiting on a child.
///
/// Short enough that a script finishing between two polls costs nothing visible,
/// long enough that a six-second import is not 300 wakeups of a thread that is
/// otherwise idle on a blocking pool.
const POLL_INTERVAL: Duration = Duration::from_millis(20);

/// The same, with extra environment variables for the child only.
///
/// Used by the credential test: the secret is placed in the child's environment
/// so it reaches the script that needs it without ever being passed as an
/// argument, where it would appear in the process list.
pub fn run_agent_script_with_env(
    script: &str,
    args: &[&str],
    env: &[(&str, &str)],
) -> Result<String, String> {
    let python = python_bin()?;
    let path = agent_dir()?.join(script);

    let mut command = Command::new(python);
    command.arg(&path).args(args).current_dir(project_root()?);
    for (name, value) in child_runtime_env() {
        command.env(name, value);
    }
    for (name, value) in env {
        command.env(name, value);
    }
    no_window_flags(&mut command);

    let stdout = run_bounded(command, script)?;
    String::from_utf8(stdout).map_err(|_| format!("{script} produced invalid UTF-8."))
}

/// Run a helper to completion, or fail with the reason it did not finish.
///
/// **A child that never finishes must not become a spinner that never stops.**
/// This is the one call every helper in the app goes through, and it waited on
/// the child with no deadline at all, so a single helper that stalled left the
/// dashboard reading "Loading the AI configuration…" forever: the request never
/// returned, no error was raised, and there was nothing on screen to act on. A
/// stalled child is not hypothetical — measured on this machine, five helpers
/// spawned at launch sat suspended with zero loaded modules and never ran at
/// all, so nothing inside the script could have rescued the call.
///
/// The wait is therefore bounded by [`HELPER_TIMEOUT`], and both pipes are
/// drained on their own threads, so a helper that prints more than a pipe can
/// hold cannot deadlock the reader either.
pub fn run_bounded(mut command: Command, script: &str) -> Result<Vec<u8>, String> {
    command
        // Closed rather than inherited. A helper that reads stdin it was never
        // given blocks forever, and inheriting means it can read the desktop
        // app's console instead of failing fast.
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = command
        .spawn()
        .map_err(|err| format!("Could not run {script}: {err}"))?;

    // Drained on their own threads, because a pipe has a finite buffer: a helper
    // that printed more than it filled and was then waited on with nobody
    // reading would deadlock, and `wait_with_output` cannot express a deadline
    // alongside that drain.
    let stdout = child.stdout.take().map(drain);
    let stderr = child.stderr.take().map(drain);

    let deadline = Instant::now() + HELPER_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    // Do NOT wait() here: kill() may not terminate a stuck process
                    // (e.g., Python hung on an import), and wait() would block
                    // forever. The child will be reaped when dropped.
                    let _ = join(stdout);
                    let _ = join(stderr);
                    return Err(format!(
                        "{script} did not finish within {} seconds. The Python interpreter may be \
                         missing a dependency, or blocked on something it has no answer for.",
                        HELPER_TIMEOUT.as_secs()
                    ));
                }
                std::thread::sleep(POLL_INTERVAL);
            }
            Err(err) => return Err(format!("Could not run {script}: {err}")),
        }
    };

    let stderr = join(stderr).unwrap_or_default();
    if !status.success() {
        let text = String::from_utf8_lossy(&stderr);
        let detail = text.lines().last().unwrap_or("no error output").trim();
        return Err(format!("{script} failed: {detail}"));
    }

    Ok(join(stdout).unwrap_or_default())
}

/// Read a child's pipe to end on its own thread, returning the handle to join.
fn drain<R: Read + Send + 'static>(mut pipe: R) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buffer = Vec::new();
        // A read error here is reported by the status check instead: the bytes
        // that did arrive are what the caller needs to explain the failure.
        let _ = pipe.read_to_end(&mut buffer);
        buffer
    })
}

fn join(handle: Option<std::thread::JoinHandle<Vec<u8>>>) -> Option<Vec<u8>> {
    handle.and_then(|handle| handle.join().ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_root_contains_the_agent_directory() {
        let root = project_root().expect("project root");
        assert!(root.join("agent").join("agent.py").exists());
    }

    /// The root is handed to Python as a script path and as a working directory,
    /// and Python cannot open a `\\?\` verbatim path -- measured, it exits 2 with
    /// `[Errno 22] Invalid argument`. Every helper would fail at once, which is
    /// exactly what "the app never stops loading" looked like.
    #[test]
    fn the_project_root_is_a_path_python_can_open() {
        let root = project_root().expect("project root");
        let text = root.to_string_lossy();
        assert!(
            !text.starts_with(r"\\?\"),
            "the project root must not be a verbatim path: {text}"
        );
    }

    #[test]
    fn verbatim_paths_are_reduced_to_ordinary_ones() {
        let drive = python_path(PathBuf::from(r"\\?\G:\Sayuri\agent\agent.py"));
        assert_eq!(drive.to_string_lossy(), r"G:\Sayuri\agent\agent.py");
        let unc = python_path(PathBuf::from(r"\\?\UNC\server\share\agent\agent.py"));
        assert_eq!(unc.to_string_lossy(), r"\\server\share\agent\agent.py");
        let plain = python_path(PathBuf::from(r"G:\Sayuri\agent\agent.py"));
        assert_eq!(plain.to_string_lossy(), r"G:\Sayuri\agent\agent.py");
    }

    #[test]
    fn agent_dir_is_under_the_project_root() {
        assert_eq!(
            agent_dir().expect("agent dir"),
            project_root().expect("project root").join("agent")
        );
    }

    #[test]
    fn python_resolution_returns_something_runnable() {
        let python = python_bin().expect("a python interpreter");
        assert!(!python.trim().is_empty());
    }

    /// **The flags must not stop the child from running at all.**
    ///
    /// `CREATE_NEW_PROCESS_GROUP` was in [`no_window_flags`] and produced a
    /// process that was alive, single-threaded, burning no CPU and executing
    /// none of its script -- so every helper returned "did not finish within
    /// 45 seconds" and the voice path never got past the setup gate. Nothing
    /// else in the suite spawns a child through these flags, so the bug was
    /// invisible to all of them.
    ///
    /// This is the test that catches it: spawn the real interpreter with the
    /// real flags, ask for one line, and require an answer. A flag that freezes
    /// a child fails here in seconds instead of shipping as a hang.
    #[cfg(windows)]
    #[test]
    fn the_window_flags_do_not_freeze_the_child() {
        let python = python_bin().expect("a python interpreter");
        let mut command = Command::new(&python);
        command.arg("-c").arg("print('ok')");
        no_window_flags(&mut command);
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = command.spawn().expect("spawn the probe child");
        let deadline = Instant::now() + Duration::from_secs(20);
        let status = loop {
            match child.try_wait().expect("poll the probe child") {
                Some(status) => break status,
                None => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        panic!(
                            "a child spawned with no_window_flags never started; \
                             the creation flags are freezing it"
                        );
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        };
        assert!(status.success(), "the probe child failed: {status}");
    }

    /// **The real helper, on the real path, answers in seconds.**
    ///
    /// [`the_window_flags_do_not_freeze_the_child`] proves a child starts; this
    /// proves the whole thing the app actually does -- [`run_agent_script`],
    /// which builds the command, applies [`no_window_flags`], drains both pipes
    /// on their own threads and waits under [`HELPER_TIMEOUT`]. It is the exact
    /// call behind "checking the setup", the token mint and the dispatch.
    ///
    /// The bound is deliberately generous: on a cold disk with antivirus
    /// scanning every `.pyd` a helper may take a couple of seconds, and a test
    /// that punishes that would be flaky. What it must not tolerate is the
    /// forty-five-second *kill* this used to hit -- a helper that needs the
    /// whole deadline was never going to answer at all.
    #[test]
    fn the_catalog_helper_answers_on_the_real_path() {
        let started = Instant::now();
        let text = run_agent_script("provider_catalog.py", &[])
            .expect("the provider catalog helper should run");
        let elapsed = started.elapsed();

        assert!(
            text.trim_start().starts_with('{'),
            "expected a JSON catalog, got: {}",
            text.chars().take(120).collect::<String>()
        );
        assert!(
            elapsed < Duration::from_secs(20),
            "the helper took {elapsed:?}; it is hanging rather than running"
        );
    }

    /// The same, for the configuration reader the setup gate waits on.
    ///
    /// `get_setup_status` reads the catalog *and* the effective configuration
    /// before it will let a call start, so a hang in either one is the whole of
    /// "Sayu could not check her setup".
    #[test]
    fn the_config_helper_answers_on_the_real_path() {
        let started = Instant::now();
        let text = run_agent_script("validate_config.py", &["--describe"])
            .expect("the configuration helper should run");
        let elapsed = started.elapsed();

        assert!(
            text.trim_start().starts_with('{'),
            "expected a JSON description, got: {}",
            text.chars().take(120).collect::<String>()
        );
        assert!(
            elapsed < Duration::from_secs(20),
            "the helper took {elapsed:?}; it is hanging rather than running"
        );
    }

    #[test]
    fn an_explicit_override_is_honoured() {
        let marker = if cfg!(windows) {
            "C:/fake/python.exe"
        } else {
            "/fake/python"
        };
        let env = PythonEnv {
            explicit: Some(marker.to_string()),
            venv: None,
        };
        assert_eq!(resolve_python(&env).expect("resolve"), marker);
    }

    #[test]
    fn an_explicit_override_beats_an_active_venv() {
        let env = PythonEnv {
            explicit: Some("explicit-python".to_string()),
            venv: Some("some-venv".to_string()),
        };
        assert_eq!(resolve_python(&env).expect("resolve"), "explicit-python");
    }

    #[test]
    fn a_missing_venv_interpreter_falls_through_to_the_next_candidate() {
        // A venv that does not exist must not shadow the repository .venv.
        let env = PythonEnv {
            explicit: None,
            venv: Some("definitely-not-a-real-venv-path".to_string()),
        };
        let resolved = resolve_python(&env).expect("resolve");
        assert!(!resolved.contains("definitely-not-a-real-venv-path"));
    }

    #[test]
    fn blank_environment_values_are_ignored() {
        let env = PythonEnv::from_process();
        for value in [&env.explicit, &env.venv].into_iter().flatten() {
            assert!(
                !value.trim().is_empty(),
                "blank values must be filtered out"
            );
        }
    }

    #[test]
    fn the_bundled_path_follows_the_platform_convention() {
        let root = std::path::Path::new("root");
        let bundled = dev_venv_interpreter(root);
        let expected_suffix = if cfg!(windows) {
            std::path::Path::new("Scripts").join("python.exe")
        } else {
            std::path::Path::new("bin").join("python")
        };
        assert!(bundled.ends_with(&expected_suffix));
    }
}
