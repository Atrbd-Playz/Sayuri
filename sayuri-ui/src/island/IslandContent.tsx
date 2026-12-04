import { ISLAND_COPY, type IslandActivity, type IslandResult, type IslandState } from "./islandCues";
import { IslandAlert, IslandArrow, IslandCheck, IslandClose, IslandGlyph } from "./IslandGlyphs";
import { IslandWaveform } from "./IslandWaveform";

/**
 * What the capsule holds, in its two sizes.
 *
 * The compact and expanded views are *different readings of the same facts*, not
 * the same card at two scales: the pill answers "what is she doing", and the card
 * answers "what happened, and what can I do about it". Everything the card adds —
 * the quote, the step count, the result, the actions — is absent from the pill
 * rather than hidden behind it, which is what keeps the pill glanceable.
 *
 * The two are rendered by one component so the avatar, the eyebrow and the state
 * vocabulary cannot drift apart between sizes.
 */
export type IslandContentProps = {
  phase: IslandState;
  expanded: boolean;
  /** The user's own words, quoted back once. */
  heard: string | null;
  /** The one line under the title: an error, a result, or the state's own copy. */
  detail: string | null;
  activity: IslandActivity | null;
  result: IslandResult | null;
  /** True only while her audio track is attached and playing. */
  speaking: boolean;
  subscribeAudioLevel: (onLevel: (level: number) => void) => () => void;
  sessionActive: boolean;
  onOpen: () => void;
  onDismiss: () => void;
  onEnd: () => void;
};

const COMPACT_TRAILING = {
  EXECUTING: "step",
  SPEAKING: "wave",
  RESULT: "check",
  ERROR: "alert",
  LISTENING: "pulse",
} as const;

export function IslandContent({
  phase,
  expanded,
  heard,
  detail,
  activity,
  result,
  speaking,
  subscribeAudioLevel,
  sessionActive,
  onOpen,
  onDismiss,
  onEnd,
}: IslandContentProps) {
  const copy = ISLAND_COPY[phase];

  if (!expanded) {
    const trailing = COMPACT_TRAILING[phase as keyof typeof COMPACT_TRAILING];
    return (
      <div className="island-compact">
        <Avatar phase={phase} size="sm" />
        <div className="island-compact__copy">
          <span className="island-eyebrow">
            <span className="island-eyebrow__dot" aria-hidden="true" />
            {copy.label}
          </span>
          <span className="island-compact__line">{heard ?? copy.title}</span>
        </div>
        <div className="island-compact__trail" data-kind={trailing ?? "none"}>
          {trailing === "wave" ? (
            <IslandWaveform subscribe={subscribeAudioLevel} active={speaking} />
          ) : trailing === "step" && activity?.step ? (
            <span className="island-step-pill" aria-label={`Step ${activity.step.index} of ${activity.step.total}`}>
              {activity.step.index}
              <span aria-hidden="true">/</span>
              {activity.step.total}
            </span>
          ) : trailing === "check" ? (
            <span className="island-status-mark is-ok" aria-hidden="true">
              <IslandCheck />
            </span>
          ) : trailing === "alert" ? (
            <span className="island-status-mark is-bad" aria-hidden="true">
              <IslandAlert />
            </span>
          ) : trailing === "pulse" ? (
            <span className="island-pulse" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  const activityVisible = Boolean(activity) || Boolean(result);
  const showShortcut = phase === "SLEEPING";

  return (
    <div className="island-expanded" data-activity={activityVisible}>
      <header className="island-expanded__head">
        <Avatar phase={phase} size="md" />
        <div className="island-expanded__heading">
          <span className="island-eyebrow">
            <span className="island-eyebrow__dot" aria-hidden="true" />
            Sayu
            <span className="island-eyebrow__sep" aria-hidden="true" />
            {copy.label}
          </span>
          <h2 className="island-expanded__title">{copy.title}</h2>
        </div>
        <button type="button" className="island-icon-btn" onClick={onDismiss} aria-label="Hide Sayu" title="Hide">
          <IslandClose />
        </button>
      </header>

      {heard && <p className="island-quote">“{heard}”</p>}

      <p className="island-expanded__detail">{detail ?? copy.detail}</p>

      {activityVisible && (
        <div className={"island-activity" + (result && !activity ? " is-result" : "")} data-tone={activity?.status === "failed" || result?.ok === false ? "bad" : result ? "ok" : "live"}>
          <span className="island-activity__glyph" aria-hidden="true">
            {result && !activity ? (
              result.ok ? (
                <IslandCheck size={15} />
              ) : (
                <IslandAlert size={15} />
              )
            ) : activity ? (
              <IslandGlyph name={activity.glyph} size={15} />
            ) : null}
          </span>
          <div className="island-activity__copy">
            <span className="island-activity__label">
              {activity && !result ? activity.label : result?.label ?? activity?.label}
            </span>
            <span className="island-activity__meta">
              {activity?.detail ??
                (activity?.step ? `Step ${activity.step.index} of ${activity.step.total}` : null) ??
                result?.detail ??
                (activity ? (activity.status === "running" ? "In progress" : "Finished") : "")}
            </span>
          </div>
          {activity?.status === "running" && !result && (
            <span className="island-activity__meter" aria-hidden="true">
              <i style={{ width: activity.step ? `${Math.round((activity.step.index / activity.step.total) * 100)}%` : "50%" }} />
            </span>
          )}
        </div>
      )}

      <footer className="island-expanded__actions">
        {showShortcut ? (
          <span className="island-shortcut">
            <kbd>Ctrl</kbd>
            <span aria-hidden="true">+</span>
            <kbd>Shift</kbd>
            <span aria-hidden="true">+</span>
            <kbd>Space</kbd>
            <span className="island-shortcut__note">to call her back</span>
          </span>
        ) : (
          <button type="button" className="island-action is-primary" onClick={onOpen}>
            <IslandArrow />
            Open Sayu
          </button>
        )}
        <div className="island-expanded__actions-right">
          {sessionActive && !showShortcut && (
            <button type="button" className="island-action" onClick={onEnd}>
              End session
            </button>
          )}
          {!showShortcut && (
            <button type="button" className="island-action is-quiet" onClick={onDismiss}>
              Hide
            </button>
          )}
        </div>
      </footer>
    </div>
  );
}

/**
 * The mark: a ring with an orbiting core.
 *
 * Deliberately not the avatar illustration. The island sits over other people's
 * windows at 34 px, where two eyes and a mouth are three grey pixels; a mark that
 * reads at that size is a shape, and the state is carried by its colour and the
 * ring around it.
 */
function Avatar({ phase, size }: { phase: IslandState; size: "sm" | "md" }) {
  return (
    <span className={"island-avatar" + (size === "md" ? " is-md" : "")} data-phase={phase} aria-hidden="true">
      <span className="island-avatar__ring" />
      <span className="island-avatar__core" />
    </span>
  );
}
