import { useEffect, useRef } from "react";
import { currentMonitor, getCurrentWindow, PhysicalPosition, PhysicalSize } from "@tauri-apps/api/window";

/**
 * The island's window is the size of its capsule, and moves with it.
 *
 * ## Why this is not a fixed window
 *
 * A transparent, always-on-top window still takes the mouse: its *transparent*
 * pixels are not click-through on Windows. So a window big enough for the
 * expanded card would sit over the top of the screen swallowing clicks for the
 * whole time she was asleep — the exact opposite of the "quietly on the
 * computer" the product is for. The window is therefore sized to the capsule,
 * and resized when the capsule grows.
 *
 * Growing is immediate and shrinking waits for the spring to finish: content
 * clipped by a window that has not caught up is a visible fault, while a window
 * a little larger than its capsule for 350 ms is invisible — the extra area is
 * transparent and nothing is under the pointer during a collapse.
 *
 * Every call is best-effort. In `vite dev` without Tauri the API rejects, and a
 * failed resize must not take the island down with it.
 */

/** The margin around the capsule, matched by `--island-gutter` in `island.css`. */
const GUTTER_X = 24;
const GUTTER_Y = 20;
const TOP_MARGIN = 10;

type Bounds = { width: number; height: number };

async function applyBounds(bounds: Bounds): Promise<void> {
  try {
    const window = getCurrentWindow();
    const monitor = await currentMonitor();
    const scale = monitor?.scaleFactor ?? (await window.scaleFactor());
    const width = Math.round(bounds.width * scale);
    const height = Math.round(bounds.height * scale);

    await window.setSize(new PhysicalSize(width, height));

    if (monitor) {
      await window.setPosition(
        new PhysicalPosition(
          monitor.position.x + Math.round((monitor.size.width - width) / 2),
          monitor.position.y + Math.round(TOP_MARGIN * scale),
        ),
      );
    }
  } catch {
    // Not running inside Tauri, or the window is gone. The island still draws;
    // it is only its frame that stays where it was.
  }
}

/**
 * Keep the frame in step with the capsule.
 *
 * Primitives rather than objects on purpose: a caller computing `{ width,
 * height }` inline would hand this a new identity on every render, and an effect
 * keyed on an object is an effect that resizes the window on every keystroke
 * anywhere in the island. The effect is keyed on the *targets* rather than on
 * the spring's current value — resizing to every intermediate frame would be a
 * resize storm for an animation whose whole point is that it is one motion.
 */
export function useIslandFrame(
  expanded: boolean,
  compactWidth: number,
  compactHeight: number,
  expandedWidth: number,
  expandedHeight: number,
): void {
  const first = useRef(true);

  useEffect(() => {
    const frame = expanded
      ? { width: expandedWidth + GUTTER_X, height: expandedHeight + GUTTER_Y }
      : { width: compactWidth + GUTTER_X, height: compactHeight + GUTTER_Y };

    if (first.current) {
      first.current = false;
      void applyBounds(frame);
      return;
    }

    if (expanded) {
      void applyBounds(frame);
      return;
    }

    const timer = window.setTimeout(() => void applyBounds(frame), 380);
    return () => window.clearTimeout(timer);
  }, [expanded, compactWidth, compactHeight, expandedWidth, expandedHeight]);
}
