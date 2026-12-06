// Window commands in the shared registry: open the selected note in its own window, gather the windows, reopen the
// windows of the last session. They live in the Window menu and the command palette.
import { t } from "../i18n";
import { registerCommand, registerMenu, registerMenuItems } from "../commands/registry";
import { selectedEntry } from "../notes/store";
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

export const WINDOW_MENU = "window";

/** Opens a note in its own window and says so when the browser blocked it. Call it straight from the click. */
export function openNoteInWindow(noteId: string): void {
  if (!openNoteWindow(noteId))
    showToast(
      t("window.blocked", "Allow pop-ups for this site to open note windows."),
      undefined,
      5000,
    );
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
    description: () => t("cmd.window.gather.hint", "Move every note window next to this one"),
    run: () => void gatherWindows(),
    enabled: () => windowsAvailable() && openWindowCount() > 0,
  });
  registerCommand({
    id: "window.reopen",
    title: () =>
      t("cmd.window.reopen", "Reopen windows from last time ({n})", { n: reopenable().length }),
    run: () => reopenSavedWindows(),
    enabled: () => windowsAvailable() && reopenable().length > 0,
  });
  registerMenuItems(WINDOW_MENU, ["window.openNote", "window.gather", "window.reopen"]);
}
