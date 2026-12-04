"""Which credential variables `agent/.env` supplies — by name, never by value.

`get_setup_status` (the gate in front of every call) decides whether this install
has a value for each variable the active profile needs. It has two sources of its
own: the OS keyring, and **its own** environment.

The second one is a lie for this product. `agent/.env` is loaded by `agent.py`,
inside the child, with `load_dotenv(override=False)`. The Tauri process never
opens that file, so `env::var_os("GOOGLE_API_KEY")` there answers for the desktop
shell's environment and nothing else. A variable that lives only in `.env`
therefore read as **missing**.

That is not an edge case here. The profile on disk is `env-realtime`, and the id
is a statement about where its keys come from: the environment and nowhere else.
On such an install the gate could never be satisfied, so pressing Call produced
"Sayu can't start a call until Google (GOOGLE_API_KEY) and LiveKit (…) are set"
for keys that were sitting on disk and that the worker was already using
successfully.

So presence is asked here, where `.env` is actually read, and the answer travels
back as a list of names. Nothing else leaves this process: the gate only needs to
know whether a variable is empty, and a probe that could return a value would be a
leak waiting for a bug. `setup_status.rs` documents the same rule from its side —
"presence only. Reading a value would put a secret in this process, and the gate
cannot be the thing that leaks one."

Usage:

    python agent/env_presence.py LIVEKIT_URL LIVEKIT_API_KEY

Prints ``{"present": ["LIVEKIT_URL"]}``.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path


def load_env() -> None:
    """Load `agent/.env` the same way `agent.py` does.

    `override=False` is the default and is load-bearing: a variable the parent
    process already set (a credential the app injected from the keyring) must
    win, because that is the value the worker will use.
    """
    try:
        from dotenv import load_dotenv
    except ImportError:
        # A worker install without python-dotenv has no `.env` route at all.
        # Reporting nothing present is the honest answer, and the keyring and
        # environment checks upstream are unaffected.
        return
    load_dotenv(Path(__file__).resolve().parent / ".env")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("names", nargs="+", help="environment variable names to report on")
    args = parser.parse_args()

    load_env()
    present = [name for name in args.names if (os.environ.get(name) or "").strip()]
    print(json.dumps({"present": present}))


if __name__ == "__main__":
    main()
