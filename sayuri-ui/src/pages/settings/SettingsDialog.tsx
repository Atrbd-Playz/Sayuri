import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { Icon } from "../home/components/Icon";
import { TabStrip } from "../../components/ui/tabstrip";
import {
  findSection,
  groupedSections,
  normaliseRoute,
  type SettingsRoute,
  type SettingsSection,
} from "./SettingsNav";
import { searchSettings, type SettingsMatch } from "./settingsIndex";
import { SettingsSearch } from "./SettingsSearch";
import { SettingsFocusContext } from "./settingsFocus";

type SettingsDialogProps = {
  initialSection?: SettingsSection;
  /** Which sub-tab to open on. Normalised against the section's own tabs. */
  initialTab?: string | null;
  onClose: () => void;
  children: (route: SettingsRoute) => React.ReactNode;
};

/** How long a row stays marked after a search result lands on it. */
const HIGHLIGHT_MS = 2600;

/**
 * The settings surface.
 *
 * ## The shape
 *
 * A full-height overlay with its own rail rather than a small modal: settings is
 * more than one screen, and a modal that has to grow into a router is worse than
 * an overlay that never has to. The rail carries the four groups — companion,
 * intelligence, access, system — and each row's description appears only on the
 * selected one, so the resting rail is a list of names rather than a wall of
 * grey prose.
 *
 * ## Search replaces the rail, it does not float over it
 *
 * Typing swaps the navigation for the results in the same column, so there is one
 * list on screen and one scroll position. A result that points at a control
 * carries that control's id into a context; the row marks itself and scrolls
 * itself into view, and the dialog clears the mark after a couple of seconds.
 * The alternative — threading a `highlight` prop through every settings page —
 * puts the search box's concern into every page's signature.
 *
 * ## Keyboard
 *
 * Down and Up move through the rail; the tab strip owns its own left and right;
 * Escape leaves, unless the search box has text, in which case Escape clears it.
 * Focus stays inside the overlay while it is open.
 */
export function SettingsDialog({
  initialSection = "appearance",
  initialTab = null,
  onClose,
  children,
}: SettingsDialogProps) {
  const [route, setRoute] = useState<SettingsRoute>(() => normaliseRoute(initialSection, initialTab));
  const [query, setQuery] = useState("");
  const [activeResult, setActiveResult] = useState(0);
  const [highlight, setHighlight] = useState<string | null>(null);
  const shellRef = useRef<HTMLElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const tabRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const reduceMotion = useReducedMotion();
  const groups = groupedSections();
  const flat = groups.flatMap((group) => group.sections);
  const { section, tab } = route;
  const current = findSection(section);
  const tabs = useMemo(() => current?.tabs ?? [], [current]);
  const results = useMemo(() => searchSettings(query), [query]);
  const searching = query.trim().length > 0;

  // Focus the overlay itself on open so the first Tab lands inside the settings
  // rather than back out in the app behind the scrim.
  useEffect(() => {
    shellRef.current?.focus();
  }, []);

  // A highlight is a pulse, not a mode. It clears itself so a row cannot be left
  // permanently ringed by a search somebody did five minutes ago.
  useEffect(() => {
    if (!highlight) return;
    const timer = window.setTimeout(() => setHighlight(null), HIGHLIGHT_MS);
    return () => window.clearTimeout(timer);
  }, [highlight]);

  const go = useCallback((next: SettingsRoute, target: string | null = null) => {
    setRoute(next);
    setHighlight(target);
    if (!target) scrollRef.current?.scrollTo({ top: 0 });
  }, []);

  const selectMatch = useCallback(
    (match: SettingsMatch) => {
      go(normaliseRoute(match.section, match.tab), match.target);
      setQuery("");
      setActiveResult(0);
      searchRef.current?.blur();
      // The rail's own selection is drawn from `route`; moving focus into the
      // content is what makes the keyboard path end where the click path does.
      window.requestAnimationFrame(() => shellRef.current?.focus());
    },
    [go],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing = Boolean(
        target?.closest("input, textarea, [contenteditable]:not([contenteditable='false'])"),
      );

      // Search is the one accelerator this overlay adds. Ctrl+F in a desktop app
      // means "find in this screen", and there is no text document here to find.
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }

      if (event.key === "Escape") {
        // Escape means "cancel the thing I am in", and inside a text field that
        // is the field — not the screen containing it. The Appearance tab's import
        // panel is a textarea, and a dialog that closes the moment you press the
        // key you reach for to back out of a paste throws away every appearance
        // change made since the dialog opened, silently and without an undo.
        if (typing) return;
        event.preventDefault();
        onClose();
        return;
      }

      if (!event.key.startsWith("Arrow") && event.key !== "Home" && event.key !== "End") return;

      // The search box owns its own arrows. It is inside the rail's scroll area,
      // but it is not the rail: moving the section selection while somebody is
      // walking a result list would change the page under the list.
      if (typing) return;

      // Only the rail's keys are handled here. The tab strip owns its own
      // arrows, and the guard is also why a select or a colour input inside the
      // content pane keeps the arrow keys for itself: focus has to be in the rail.
      if (!railRef.current?.contains(document.activeElement)) return;

      // The rail is a vertical list, so it takes the vertical keys and nothing else.
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;

      const list = flat.map((entry) => entry.id);
      const index = list.indexOf(section);
      const last = list.length - 1;
      if (index < 0) return;
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? last
            : event.key === "ArrowDown"
              ? Math.min(index + 1, last)
              : Math.max(index - 1, 0);

      event.preventDefault();
      go(normaliseRoute(list[next] as SettingsSection, null));
    };

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [flat, onClose, section, go]);

  // Follow the selection, so arrow-key navigation and click agree. Each level
  // only claims focus from within itself: stepping down to a section that has a
  // tab strip used to dump focus into the strip, and then the next ArrowUp went
  // nowhere and the rail became unreachable without a click.
  useEffect(() => {
    if (railRef.current?.contains(document.activeElement)) {
      railRef.current?.querySelector<HTMLElement>(`[data-section="${CSS.escape(section)}"]`)?.focus();
    }
    if (tab && tabRef.current?.contains(document.activeElement)) {
      tabRef.current?.querySelector<HTMLElement>(`[data-tab="${CSS.escape(tab)}"]`)?.focus();
    }
  }, [section, tab]);

  /** Keep Tab inside the overlay while it is open. */
  const trapFocus = useCallback((event: React.KeyboardEvent) => {
    if (event.key !== "Tab" || !shellRef.current) return;
    const focusable = shellRef.current.querySelectorAll<HTMLElement>(
      'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
    );
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }, []);

  // The `animate` frame is the one the pane rests at, so `opacity` there is 1 in
  // both branches. It was 0 in the motion branch only, which is the branch almost
  // everybody gets — the reduced-motion branch was correct the whole time, which
  // is why the bug read as "settings shows the tabs and nothing else".
  const transition = reduceMotion
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 } }
    : {
        initial: { opacity: 0, y: 10 },
        animate: { opacity: 1, y: 0 },
        exit: { opacity: 0, y: -6 },
      };

  return (
    <div className="settings-scrim settings-scrim--wide" role="presentation" onMouseDown={onClose}>
      <section
        className="settings-shell"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        aria-describedby="settings-summary"
        ref={shellRef}
        tabIndex={-1}
        onKeyDown={trapFocus}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <aside className="settings-rail">
          <header>
            <div className="settings-rail-heading">
              <p className="eyebrow">Sayu</p>
              <button type="button" className="settings-rail-dismiss" onClick={onClose} aria-label="Close settings">
                <Icon name="close" size={15} />
              </button>
            </div>
            <h2 id="settings-title">Settings</h2>
            <p id="settings-summary" className="settings-rail-summary">
              {searching
                ? `${results.length} ${results.length === 1 ? "setting" : "settings"} match “${query.trim()}”`
                : current?.description}
            </p>
          </header>

          <div className="settings-rail-scroll">
            <SettingsSearch
              query={query}
              onQueryChange={(value) => {
                setQuery(value);
                setActiveResult(0);
              }}
              results={results}
              activeIndex={activeResult}
              onActiveIndexChange={setActiveResult}
              onSelect={selectMatch}
              inputRef={searchRef}
            />

            {!searching && (
              <nav aria-label="Settings sections" ref={railRef}>
                {groups.map((group) => (
                  <div className="settings-rail-group" key={group.group}>
                    <span className="settings-rail-label">{group.group}</span>
                    {group.sections.map((entry) => (
                      <button
                        key={entry.id}
                        type="button"
                        data-section={entry.id}
                        className={section === entry.id ? "is-active" : ""}
                        aria-current={section === entry.id ? "page" : undefined}
                        onClick={() => go(normaliseRoute(entry.id, null))}
                      >
                        <span className="settings-rail-icon">
                          <Icon name={entry.icon} size={15} />
                        </span>
                        <span className="settings-rail-copy">
                          <span className="settings-rail-name">{entry.label}</span>
                          <span className="settings-rail-note">{entry.description}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                ))}
              </nav>
            )}
          </div>

          <footer>
            <button type="button" className="settings-rail-close" onClick={onClose}>
              Close
              <kbd>Esc</kbd>
            </button>
          </footer>
        </aside>

        <div className="settings-content">
          {tabs.length > 0 && (
            <TabStrip
              ref={tabRef}
              items={tabs}
              value={tab ?? tabs[0].id}
              onChange={(next) => go(normaliseRoute(section, next))}
              label={`${current?.label} stages`}
            />
          )}

          <div className="settings-content-scroll" ref={scrollRef}>
            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                // Tab switches animate as well as section switches. The key is the
                // whole route, so a tab with the same name in another section
                // still counts as a move.
                key={`${section}:${tab ?? ""}`}
                className="settings-content-inner"
                initial={transition.initial}
                animate={transition.animate}
                exit={transition.exit}
                transition={{ duration: reduceMotion ? 0.12 : 0.22, ease: [0.22, 1, 0.36, 1] }}
              >
                <SettingsFocusContext.Provider value={highlight}>
                  {children(route)}
                </SettingsFocusContext.Provider>
              </motion.div>
            </AnimatePresence>
          </div>
        </div>
      </section>
    </div>
  );
}
