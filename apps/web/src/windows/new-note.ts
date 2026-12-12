// Creating a note in a window of its own. The main window's "New note in a new window" and the secondary windows'
// Ctrl+N share it: a note window has no list to show a new note in, so a new note there opens in a new window.
import { registerCommand } from "../commands/registry";
import { isAppWindow, isMac } from "../commands/platform";
import { t } from "../i18n";
import { canWrite, createNote } from "../notes/store";
import { getPlatform } from "../platform";
import { openNoteInWindow } from "./commands";
import { reserveNoteWindow, windowsAvailable } from "./registry";

/** Makes a note without leaving the one shown here and opens it in its own window. */
export async function newNoteInNewWindow(): Promise<void> {
  // A browser lets only the click itself open a window, so on the web an empty window opens now and shows the note
  // once it exists; the desktop app needs no click.
  const slot = getPlatform().desktop ? null : reserveNoteWindow();
  if (!slot) {
    openNoteInWindow(await createNote("", { open: false })); // reports a refused pop-up
    return;
  }
  let id: string;
  try {
    id = await createNote("", { open: false });
  } catch (err) {
    slot.cancel();
    throw err;
  }
  slot.show(id);
}

/** In a note window New note (the same chord as in the main window) opens the new note in a new window. */
export function registerNoteWindowCommands(): void {
  registerCommand({
    id: "file.newNote",
    title: () => t("cmd.file.newNote", "New note"),
    shortcut: isAppWindow() ? "Mod+N" : isMac() ? "Ctrl+Alt+N" : "Alt+N",
    noForward: true,
    run: newNoteInNewWindow,
    enabled: () => canWrite() && windowsAvailable(),
  });
  registerCommand({
    id: "file.newNoteWindow",
    title: () => t("cmd.file.newNoteWindow", "New note in a new window"),
    shortcut: "Mod+Alt+N",
    noForward: true,
    run: newNoteInNewWindow,
    enabled: () => canWrite() && windowsAvailable(),
  });
}
