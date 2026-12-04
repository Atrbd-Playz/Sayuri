import { useEffect, useId, useRef } from "react";

import { Hint } from "../../../components/ui/hint";
import { useSettingFocus } from "../settingsFocus";

/**
 * One setting: a name, an explanation, and exactly one control.
 *
 * ## Why a row rather than a stack
 *
 * The settings pages were a column of label-above-control pairs, which reads
 * fine for a form and badly for a *settings list*: every control started at a
 * different x, the eye had to re-find the left edge on every line, and a toggle
 * sat under its own name with a third of the window empty beside it. A row puts
 * the words on one side and the control on the other, so the controls line up
 * in a column and can be scanned without reading.
 *
 * ## The control is the caller's
 *
 * This deliberately does not know what a switch or a dropdown is. It owns the
 * label, the help, the description and the highlight; the caller owns the
 * control, because the same row holds a toggle, a chooser, a slider, a button
 * and a read-only status — and a component that tried to be all five would be
 * five components with a `switch` on a string.
 *
 * ## The description is not a tooltip
 *
 * `description` is rendered. `help` goes behind the `?`. The rule is the one the
 * `Hint` component already states: a tooltip repeats something available
 * elsewhere, and the sentence that *is* the setting — "one folder on this
 * computer" — has to be readable without hovering.
 */
export type SettingRowProps = {
  /** Matches a search entry's `target`, so a result can point at this row. */
  id: string;
  label: string;
  /** A line under the label. Use it for the consequence, not the definition. */
  description?: string;
  /** The `?` tooltip. */
  help?: string;
  /** The control, right-aligned on a wide window and below the label on a narrow one. */
  children: React.ReactNode;
  /** Some controls need the full width; this stacks them under the label. */
  layout?: "inline" | "stacked";
  /** A destructive or risky setting, marked with the danger accent on its left. */
  tone?: "default" | "danger";
};

export function SettingRow({
  id,
  label,
  description,
  help,
  children,
  layout = "inline",
  tone = "default",
}: SettingRowProps) {
  const focused = useSettingFocus(id);
  const rowRef = useRef<HTMLDivElement>(null);
  const labelId = useId();

  useEffect(() => {
    if (!focused) return;
    rowRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [focused]);

  return (
    <div
      ref={rowRef}
      id={`setting-${id}`}
      className="setting-row"
      data-layout={layout}
      data-tone={tone}
      data-highlighted={focused || undefined}
      role="group"
      aria-labelledby={labelId}
    >
      <div className="setting-row__text">
        <div className="setting-row__head">
          <span className="setting-row__label" id={labelId}>
            {label}
          </span>
          {help && <Hint>{help}</Hint>}
        </div>
        {description && <p className="setting-row__description">{description}</p>}
      </div>
      <div className="setting-row__control">{children}</div>
    </div>
  );
}
