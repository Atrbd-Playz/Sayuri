import type { IslandGlyph } from "./islandCues";

/**
 * The island's own icon set.
 *
 * Phosphor and Lucide are in the app, but this bundle is a separate window with
 * its own budget (`scripts/verify-island-boundary.mts` exists to keep it that
 * way), and importing an icon library into it for eight glyphs would pull the
 * whole barrel in. These are single paths on a 24-unit grid, stroked with
 * `currentColor`, so a glyph takes the state's own tone without a second prop.
 */
const PATHS: Record<IslandGlyph, string> = {
  search: "M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13Zm5 -1.5L20 20",
  globe: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm-9-9h18M12 3c2.6 2.4 4 5.5 4 9s-1.4 6.6-4 9c-2.6-2.4-4-5.5-4-9s1.4-6.6 4-9Z",
  app: "M4.5 5.5h6v6h-6v-6Zm9 0h6v6h-6v-6Zm-9 9h6v6h-6v-6Zm9 0h6v6h-6v-6Z",
  message: "M4 6.5h16v10H9l-5 4v-14Z",
  music: "M9 18.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm0 0V5l10-2v11.5M19 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z",
  desktop: "M3.5 5h17v11h-17V5Zm6 14h5M12 16v3",
  task: "M5 7h4M5 12h4M5 17h4m5-10 2.5 2.5L21 5m-4.5 7.5L19 15l3.5-3.5M13 17l2.5 2.5L21 14",
  weather: "M7 17a4 4 0 0 1 .6-8A5.5 5.5 0 0 1 18 10.2 3.4 3.4 0 0 1 17.5 17H7Zm5-14v2m-6.4 .6L7 7m8-1.4L16.4 4",
  news: "M4 5h13v14H6a2 2 0 0 1-2-2V5Zm13 5h3v7a2 2 0 0 1-2 2m-9-8h6m-6 4h6m-6 3h4",
  memory: "M8 4h8v3H8V4Zm-3 7h14v9H5v-9Zm3 3v3m3-3v3m3-3v3",
  window: "M3.5 5.5h17v13h-17v-13Zm0 4h17M7 7.5h.01M9.5 7.5h.01",
  stop: "M7 7h10v10H7V7Z",
  tool: "M14.5 6.5a4 4 0 0 0-5 5L4 17l3 3 5.5-5.5a4 4 0 0 0 5-5l-2.5 2.5-2.5-2.5 2.5-2.5Z",
};

export function IslandGlyph({ name, size = 14 }: { name: IslandGlyph; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}

/** A check, for a finished result. */
export function IslandCheck({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="m5 12.5 4.5 4.5L19 7" />
    </svg>
  );
}

/** A quiet alert, for a failure. A triangle would shout. */
export function IslandAlert({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="8.2" />
      <path d="M12 8v4.6M12 15.8h.01" />
    </svg>
  );
}

/** Collapse / dismiss. */
export function IslandClose({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" focusable="false">
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

/** Open the dashboard. */
export function IslandArrow({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M7 17 17 7M9 7h8v8" />
    </svg>
  );
}
