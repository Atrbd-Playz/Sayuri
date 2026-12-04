import { createContext, useContext } from "react";

/**
 * Which setting a search result pointed at.
 *
 * A context rather than a prop: the search lives in the dialog, the rows live
 * three levels down inside whichever page renders them, and threading a
 * `highlight` prop through every page — including the ones that do not use a
 * row — would put the dialog's concern in every signature. The value is the id
 * of one row, or `null`.
 *
 * `useSettingFocus` is the only reader. A row that has the focused id marks
 * itself with a data attribute and scrolls itself into view; the dialog clears
 * the value after a couple of seconds, which is what turns the highlight into a
 * pulse rather than a state that has to be dismissed.
 */
export const SettingsFocusContext = createContext<string | null>(null);

export function useSettingFocus(id: string): boolean {
  return useContext(SettingsFocusContext) === id;
}
