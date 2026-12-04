"""Mint a room token, and report the address it belongs to.

One script rather than two because the token and the URL are one credential: they
have to come from the same `.env`/keyring pair, and a helper that answered with a
token for one project and an address for another would produce a connect that
fails with LiveKit's own generic error.

The address travels back to the UI from here rather than from a `VITE_` variable
because Vite substitutes those **at build time**: a released installer shipped
whatever the building machine had in the gitignored `sayuri-ui/.env`, so a build
without it shipped `undefined` and refused every call regardless of what the user
had just entered in Settings. `LIVEKIT_URL` is not a secret -- it is the project
address the bundle used to publish anyway -- but it is part of the same
configuration as the two keys, so it is read where they are read.

Usage:

    python agent/livekit_token.py <room> <identity>

Prints ``{"token": "...", "url": "wss://..."}``.
"""

import argparse
import json
import os
from datetime import timedelta
from pathlib import Path

from dotenv import load_dotenv
from livekit import api

REQUIRED = ("LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET")


def credentials() -> tuple[str, str, str]:
    """The three values, or a sentence naming the ones that are missing.

    `SystemExit` rather than a bare `os.environ[...]` on purpose: a KeyError
    reaches the app as `livekit_token.py failed: KeyError: 'LIVEKIT_URL'`, which
    names a Python type instead of the setting the person has to add.
    """
    load_dotenv(Path(__file__).with_name(".env"))
    missing = [name for name in REQUIRED if not (os.environ.get(name) or "").strip()]
    if missing:
        raise SystemExit(
            "LiveKit is not configured: "
            + ", ".join(missing)
            + " is not set. Add it in Settings, under Providers, or in agent/.env."
        )
    return (
        os.environ["LIVEKIT_URL"].strip(),
        os.environ["LIVEKIT_API_KEY"].strip(),
        os.environ["LIVEKIT_API_SECRET"].strip(),
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("room")
    parser.add_argument("identity")
    args = parser.parse_args()

    url, api_key, api_secret = credentials()
    token = (
        api.AccessToken(api_key, api_secret)
        .with_identity(args.identity)
        .with_name(args.identity)
        .with_ttl(timedelta(minutes=10))
        .with_grants(
            api.VideoGrants(
                room_join=True,
                room=args.room,
                can_publish=True,
                can_subscribe=True,
                can_publish_data=True,
            )
        )
    )
    print(json.dumps({"token": token.to_jwt(), "url": url}))


if __name__ == "__main__":
    main()
