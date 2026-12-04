import { useEffect, useRef } from "react";

import type { SettingsMatch } from "./settingsIndex";

/**
 * The settings search field and its results.
 *
 * ## It is a real search, not a filter chip
 *
 * The index covers every screen, including the ones not mounted, so typing
 * "microphone" from the Providers screen finds the Wake row. That is the only
 * version of this feature worth having; a box that searched the open page would
 * be a faster way to read the page you are already looking at.
 *
 * ## The keyboard model
 *
 * Down and Up move through the results, Enter opens the highlighted one, Escape
 * clears the query (a second Escape then leaves Settings, because the dialog's
 * own handler sees an empty box). Typing keeps the first result selected, so
 * Enter after a word always does something rather than nothing.
 *
 * ## Why the results replace the rail rather than float over it
 *
 * A popover over a navigation rail is two lists in one column, and the one you
 * are reading is the one underneath the pointer. Replacing the rail in place
 * keeps one list, one scroll position and one focus ring — and the section
 * headings stay visible in each row, so the result still says where it lives.
 */
export type SettingsSearchProps = {
  query: string;
  onQueryChange: (value: string) => void;
  results: SettingsMatch[];
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onSelect: (match: SettingsMatch) => void;
  inputRef: React.RefObject<HTMLInputElement | null>;
};

export function SettingsSearch({
  query,
  onQueryChange,
  results,
  activeIndex,
  onActiveIndexChange,
  onSelect,
  inputRef,
}: SettingsSearchProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const searching = query.trim().length > 0;

  // Keep the highlighted row inside the list as the arrow keys move it.
  useEffect(() => {
    const row = listRef.current?.querySelector<HTMLElement>(`[data-result="${activeIndex}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  return (
    <div className="settings-search">
      <div className="settings-search__field" data-active={searching}>
        <svg
          className="settings-search__icon"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <circle cx="10.5" cy="10.5" r="6.5" />
          <path d="m15.5 15.5 4.5 4.5" />
        </svg>
        <input
          ref={inputRef}
          type="search"
          value={query}
          placeholder="Search settings"
          aria-label="Search settings"
          aria-controls="settings-search-results"
          aria-expanded={searching}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            onQueryChange(event.target.value);
            onActiveIndexChange(0);
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              onActiveIndexChange(Math.min(activeIndex + 1, Math.max(0, results.length - 1)));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              onActiveIndexChange(Math.max(activeIndex - 1, 0));
            } else if (event.key === "Enter") {
              const match = results[activeIndex];
              if (match) {
                event.preventDefault();
                onSelect(match);
              }
            } else if (event.key === "Escape" && searching) {
              // The dialog's Escape would close the whole overlay. Inside a
              // search box with text in it, the thing to cancel is the query.
              event.preventDefault();
              event.stopPropagation();
              onQueryChange("");
            }
          }}
        />
        {searching ? (
          <button
            type="button"
            className="settings-search__clear"
            aria-label="Clear search"
            onClick={() => {
              onQueryChange("");
              inputRef.current?.focus();
            }}
          >
            ×
          </button>
        ) : (
          <kbd className="settings-search__hint">Ctrl F</kbd>
        )}
      </div>

      {searching && (
        <div
          className="settings-search__results"
          id="settings-search-results"
          ref={listRef}
          role="listbox"
          aria-label="Settings results"
        >
          {results.length === 0 ? (
            <div className="settings-search__empty">
              <p>No setting matches “{query.trim()}”.</p>
              <p>Try “microphone”, “api key”, “music” or “timeout”.</p>
            </div>
          ) : (
            results.map((match, index) => {
              // The category is a group heading, not a per-row tag. Four rows from
              // Wake each repeating "WAKE & LIFECYCLE" is four lines of metadata
              // above four one-line labels — noise that made the list look taller
              // than the rail it lives in.
              const startsGroup = index === 0 || results[index - 1].section !== match.section;
              return (
                <button
                  key={match.id}
                  type="button"
                  role="option"
                  aria-selected={index === activeIndex}
                  data-result={index}
                  data-group-start={startsGroup || undefined}
                  className="settings-search__result"
                  onMouseEnter={() => onActiveIndexChange(index)}
                  onClick={() => onSelect(match)}
                >
                  <span className="settings-search__result-copy">
                    {startsGroup && (
                      <span className="settings-search__result-section">{match.sectionLabel}</span>
                    )}
                    <span className="settings-search__result-label">{match.label}</span>
                    <span className="settings-search__result-detail">{match.description}</span>
                  </span>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
