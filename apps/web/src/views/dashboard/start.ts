// "Open the dashboard on start": once the first note index is loaded, the main window shows the dashboard expanded,
// unless a note or file was asked for (URL note id, OS file open, launch queue). Popups never do.
import { getSettings } from "../../settings";
import { getNotesState, subscribeNotes } from "../../notes/store";
import { openView } from "../store";

export interface StartIntent {
  /** A popup or other secondary window. */
  secondary: boolean;
  /** A note id in the URL, a launched file or similar: the user asked for something specific. */
  pending: boolean;
}

/** Pure decision, used by `startDashboardOnStart` and the tests. */
export const shouldOpenOnStart = (on: boolean, intent: StartIntent): boolean =>
  on && !intent.secondary && !intent.pending;

export function startDashboardOnStart(intent: StartIntent): void {
  if (!shouldOpenOnStart(getSettings().dashboardOnStart, intent)) return;
  let done = false;
  const go = (): void => {
    if (done || !getNotesState().ready) return;
    done = true;
    off();
    if (getNotesState().selectedId === null) openView("dashboard", { expanded: true });
  };
  const off = subscribeNotes(go);
  go();
}
