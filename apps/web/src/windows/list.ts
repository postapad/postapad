// The windows of this profile as a list for the window finder (Ctrl+Alt+P): the main window, note windows, the sidebar
// window and the group window. Picking one brings it to the front.
import { t } from "../i18n";
import { getEntry } from "../notes/store";
import { isGroupsWindowOpen, openGroupsWindow } from "../sidebar/groups-host";
import { openNoteWindow, openWindowIds } from "./registry";
import { raiseThisWindow } from "./raise";
import { focusSidebarWindow, isSidebarWindowOpen } from "./sidebar-host";

export interface WindowRow {
  /** Stable key: `main`, `sidebar`, `groups` or `note:<id>`. */
  id: string;
  title: string;
}

export function listWindows(): WindowRow[] {
  const rows: WindowRow[] = [{ id: "main", title: t("window.list.main", "Main window") }];
  for (const id of openWindowIds().sort()) {
    const e = getEntry(id);
    const name = e && !e.untitled ? e.title : t("window.untitled", "Untitled note");
    rows.push({ id: `note:${id}`, title: t("window.list.note", "Note: {title}", { title: name }) });
  }
  if (isSidebarWindowOpen())
    rows.push({ id: "sidebar", title: t("window.list.sidebar", "Sidebar window") });
  if (isGroupsWindowOpen())
    rows.push({ id: "groups", title: t("window.list.groups", "Groups window") });
  return rows;
}

/** Brings the window of a row to the front. */
export function focusWindowRow(id: string): void {
  if (id === "main") raiseThisWindow();
  else if (id === "sidebar") focusSidebarWindow();
  else if (id === "groups") openGroupsWindow();
  else if (id.startsWith("note:")) openNoteWindow(id.slice(5));
}
