"""One Windows-aware subprocess policy for agent tools.

Runtime subprocesses must not open console windows.  Interactive developer
commands are intentionally outside this module and keep their own terminal.

## The flag that matters, and the one that looks like it should

`CREATE_NO_WINDOW` is what suppresses the window. **`DETACHED_PROCESS` does the
opposite on a machine whose default terminal application is Windows Terminal**,
and it was in every combination this repository produced. Measured by creating
console children from a console-less parent and enumerating visible windows:

    (no flags)                                                 -> window
    CREATE_NO_WINDOW                                           -> none
    CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP                -> none
    DETACHED_PROCESS                                           -> window
    CREATE_NO_WINDOW | DETACHED_PROCESS | NEW_PROCESS_GROUP    -> window   (ours)

The window was a Windows Terminal one titled with the interpreter's own path --
``G:\\Project\\Sayuri\\.venv\\Scripts\\python.exe`` -- which is the "CMD window"
that appeared on a tool read, a settings save and a worker start alike. The app
ships as a GUI-subsystem process with no console to inherit, so every child it
starts needs `CREATE_NO_WINDOW` and nothing else.

`DETACHED_PROCESS` was only ever there for "does not inherit the parent's
console", and a parent with no console has nothing to inherit.
`CREATE_NEW_PROCESS_GROUP` is kept: it is measured to be free of the window and
it keeps a Ctrl+Break in a developer terminal from reaching a worker that is
meant to outlive it.
"""

from __future__ import annotations

import functools
import subprocess
import sys
from collections.abc import Mapping, Sequence
from typing import Any

#: `CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP`. See the module docstring for
#: the measurement; both halves are load-bearing for different reasons.
_NO_WINDOW = 0x08000000
_NEW_PROCESS_GROUP = 0x00000002


def windows_creation_flags() -> int:
    if sys.platform != "win32":
        return 0
    return getattr(subprocess, "CREATE_NO_WINDOW", _NO_WINDOW) | getattr(
        subprocess, "CREATE_NEW_PROCESS_GROUP", _NEW_PROCESS_GROUP
    )


def popen(command: Sequence[str], **kwargs: Any) -> subprocess.Popen[Any]:
    if sys.platform == "win32":
        existing = int(kwargs.pop("creationflags", 0) or 0)
        kwargs["creationflags"] = existing | windows_creation_flags()
    return subprocess.Popen(list(command), **kwargs)


def run(
    command: Sequence[str],
    *,
    capture_output: bool = False,
    text: bool = False,
    timeout: float | None = None,
    check: bool = False,
    env: Mapping[str, str] | None = None,
    cwd: str | None = None,
    **kwargs: Any,
) -> subprocess.CompletedProcess[Any]:
    options: dict[str, Any] = dict(kwargs)
    if capture_output:
        options["capture_output"] = True
    if text:
        options["text"] = True
    if timeout is not None:
        options["timeout"] = timeout
    if check:
        options["check"] = True
    if env is not None:
        options["env"] = dict(env)
    if cwd is not None:
        options["cwd"] = cwd
    if sys.platform == "win32":
        options.setdefault("creationflags", windows_creation_flags())
    return subprocess.run(list(command), **options)


def install() -> None:
    """Apply the policy to children this module does not start itself.

    `process_launch` covers the tools, and it cannot cover a library. Playwright
    starts its own Node driver with `asyncio.create_subprocess_exec` (which ends
    at `subprocess.Popen`), and Node is a console application -- so from a worker
    with no console the first browser call opened a terminal window titled
    `node.exe`. The spawn happens inside the library, which is why the policy
    has to be installed once, at the point every later spawn passes through,
    rather than at each call site that happens to know about it.

    Idempotent, Windows-only, and additive: a caller that already asked for
    flags keeps them.
    """
    if sys.platform != "win32" or getattr(subprocess.Popen, "_sayuri_no_window", False):
        return

    original = subprocess.Popen.__init__

    @functools.wraps(original)
    def patched(self: Any, *args: Any, **kwargs: Any) -> Any:
        existing = int(kwargs.get("creationflags") or 0)
        kwargs["creationflags"] = existing | windows_creation_flags()
        return original(self, *args, **kwargs)

    subprocess.Popen.__init__ = patched  # type: ignore[method-assign]
    subprocess.Popen._sayuri_no_window = True  # type: ignore[attr-defined]
