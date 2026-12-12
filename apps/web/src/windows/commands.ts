// Window commands in the shared registry: open the selected note in its own window, gather the windows, reopen the
// windows of the last session. They live in the Window menu and the command palette.
import { t } from "../i18n";
import { registerCommand, registerMenu, registerMenuItems } from "../commands/registry";
import { selectedEntry, selectedId } from "../notes/store";
import { getBindingStatus, takeOverShown } from "../editor/binding";
import { showToast } from "../shell/toast";
import {
  gatherWindows,
  openNoteWindow,
  openWindowCount,
  reopenWindows,
  reopenable,
  windowsAvailable,
} from "./registry";
import { canDetach, detachNote } from "./detach";
import {
  closeGroupsWindow,
  groupsWindowAvailable,
  isGroupsWindowOpen,
  openGroupsWindow,
} from "../sidebar/groups-host";
import {
  closeSidebarWindow,
  isSidebarWindowOpen,
  openSidebarWindow,
  sidebarWindowAvailable,
} from "./sidebar-host";

export const WINDOW_MENU = "window";

/** Opens a note in its own window and says so when the browser blocked it. Call it straight from the click. */
export function openNoteInWindow(noteId: string): boolean {
  if (openNoteWindow(noteId)) return true;
  showToast(
    t("window.blocked", "Allow pop-ups for this site to open note windows."),
    undefined,
    5000,
  );
  return false;
}

/** Reopens the remembered windows (straight from a click) and reports how many the browser refused. */
export function reopenSavedWindows(): void {
  if (reopenWindows() > 0)
    showToast(
      t("window.blocked", "Allow pop-ups for this site to open note windows."),
      undefined,
      5000,
    );
}

export function registerWindowCommands(): void {
  registerMenu({ id: WINDOW_MENU, title: () => t("menu.window", "Window"), order: 35 });
  registerCommand({
    id: "window.openNote",
    title: () => t("cmd.window.openNote", "Open note in new window"),
    run: () => {
      const e = selectedEntry();
      if (e) openNoteInWindow(e.id); // synchronous: the browser lets a click open a window only straight away
    },
    enabled: () => {
      const e = selectedEntry();
      return windowsAvailable() && e?.trashedAt === null && !e.readOnly;
    },
  });
  registerCommand({
    id: "window.detach",
    title: () => t("cmd.window.detach", "Move note to its own window"),
    description: () =>
      t("cmd.window.detach.hint", "This window keeps only the sidebar until you pick a note again"),
    // Replaces CodeMirror's Ctrl+D (select next occurrence), which the editor no longer binds.
    shortcut: "Mod+D",
    run: () => {
      const id = selectedId();
      if (id !== null) detachNote(id); // synchronous, like window.openNote
    },
    enabled: () => canDetach(selectedId()),
  });
  registerCommand({
    id: "window.takeOver",
    title: () => t("cmd.window.takeOver", "Take over editing"),
    description: () =>
      t("cmd.window.takeOver.hint", "Edit this note here when another window is editing it"),
    run: () => void takeOverShown(),
    enabled: () => {
      const r = getBindingStatus().readOnly;
      return r === "other-window" || r === "moved";
    },
  });
  registerCommand({
    id: "window.gather",
    title: () => t("cmd.window.gather", "Gather windows"),
    description: () =>
      t(
        "cmd.window.gather.hint",
        "Move every note window next to this one and bring all windows to the front",
      ),
    run: () => void gatherWindows(),
    enabled: () =>
      windowsAvailable() &&
      (openWindowCount() > 0 || isSidebarWindowOpen() || isGroupsWindowOpen()),
  });
  registerCommand({
    id: "window.reopen",
    title: () =>
      t("cmd.window.reopen", "Reopen windows from last time ({n})", { n: reopenable().length }),
    run: () => reopenSavedWindows(),
    enabled: () => windowsAvailable() && reopenable().length > 0,
  });
  registerCommand({
    id: "window.detachGroups",
    title: () => t("cmd.window.detachGroups", "Open groups in their own window"),
    description: () =>
      t(
        "cmd.window.detachGroups.hint",
        "The group tree leaves the sidebar and moves into a window",
      ),
    run: () => void openGroupsWindow(), // synchronous: the browser lets a click open a window only straight away
    enabled: () => groupsWindowAvailable() && !isGroupsWindowOpen(),
  });
  registerCommand({
    id: "window.attachGroups",
    title: () => t("cmd.window.attachGroups", "Put groups back in the sidebar"),
    run: () => closeGroupsWindow(),
    enabled: () => isGroupsWindowOpen(),
  });
  registerCommand({
    id: "window.detachSidebar",
    title: () => t("cmd.window.detachSidebar", "Open sidebar in its own window"),
    description: () =>
      t(
        "cmd.window.detachSidebar.hint",
        "This window keeps the editor; a note picked in the sidebar window opens here",
      ),
    run: () => void openSidebarWindow(), // synchronous: the browser lets a click open a window only straight away
    enabled: () => sidebarWindowAvailable() && !isSidebarWindowOpen(),
  });
  registerCommand({
    id: "window.attachSidebar",
    title: () => t("cmd.window.attachSidebar", "Put the sidebar back in this window"),
    run: () => closeSidebarWindow(),
    enabled: () => isSidebarWindowOpen(),
  });
  registerMenuItems(WINDOW_MENU, [
    "window.openNote",
    "window.detach",
    "window.detachSidebar",
    "window.attachSidebar",
    "window.detachGroups",
    "window.attachGroups",
    "window.gather",
    "window.reopen",
  ]);
}
