import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { CompanionState, LifecycleTransition } from "../types";

/**
 * The companion's lifecycle state, as the runtime reports it.
 *
 * ## Why the dashboard needs this at all
 *
 * The dashboard used to derive the avatar from its *own* voice session, and
 * that is still the right answer while the dashboard is the thing talking to
 * her. It stopped being the whole answer once the island became a surface: a
 * conversation can be happening in a window this one cannot see, and the
 * presence layer would show the resting face through all of it.
 *
 * The lifecycle event is the one state both surfaces render (ADR-0005), so the
 * dashboard follows it when its own session is not the one speaking.
 *
 * ## The two reads, and the order they happen in
 *
 * `lifecycle_state` is an *event*, so it only reaches a listener that was
 * attached before it fired. Opening the dashboard mid-conversation would
 * therefore show the resting face until the next transition — which might be the
 * end of the conversation. `companion_state` is the read that closes the gap.
 *
 * They are issued together and the event wins if it arrives first: the seed uses
 * a functional update (`seen ?? current`), so a transition that landed while the
 * read was in flight is not overwritten by the older answer. Reading first and
 * subscribing after would leave a real gap in which a transition is lost.
 *
 * Returns `null` until something has been read, which is distinct from
 * `SLEEPING`: "not asked yet" and "she is asleep" are different claims, and the
 * caller decides what to draw in the first case.
 */
export function useCompanionLifecycle(): CompanionState | null {
  const [state, setState] = useState<CompanionState | null>(null);

  useEffect(() => {
    // Outside Tauri (a plain `npm run dev`, a test) there is no lifecycle to
    // follow. The caller falls back to its own voice status, which is exactly
    // what it did before this hook existed.
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;

    let active = true;
    let unlisten: UnlistenFn | undefined;

    void (async () => {
      try {
        const [stop, current] = await Promise.all([
          listen<LifecycleTransition>("lifecycle_state", (event) => {
            if (active) setState(event.payload.to);
          }),
          invoke<CompanionState>("companion_state"),
        ]);
        if (!active) {
          // Unmounted while the promises were in flight; without this the
          // listener stays attached to a hook nobody holds.
          stop();
          return;
        }
        unlisten = stop;
        setState((seen) => seen ?? current);
      } catch {
        // No IPC, or a build that does not register the command. A missing
        // lifecycle is not a crash: the dashboard keeps its own voice status.
      }
    })();

    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  return state;
}
