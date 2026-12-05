// Note commands in the shared registry (menu, palette, shortcuts). They act on the selected note.
import { t } from "../i18n";
import { registerCommand, registerMenu, registerMenuItems } from "../commands/registry";
import {
  archiveNote,
  createNote,
  getBackend,
  restoreNote,
  selectedEntry,
  setPinned,
  trashNote,
  unarchiveNote,
} from "./store";

export const NOTES_MENU = "notes";

function onSelected(fn: (id: string) => Promise<unknown>): () => Promise<void> {
  return async () => {
    const e = selectedEntry();
    if (e) await fn(e.id);
  };
}

export function registerNoteCommands(): void {
  registerMenu({ id: NOTES_MENU, title: () => t("menu.notes", "Notes"), order: 25 });

  registerCommand({
    id: "file.newNote",
    title: () => t("cmd.file.newNote", "New note"),
    run: async () => void (await createNote()),
    enabled: () => {
      try {
        getBackend();
        return true;
      } catch {
        return false;
      }
    },
  });
  const live = () => {
    const e = selectedEntry();
    return e !== undefined && e.trashedAt === null;
  };
  registerCommand({
    id: "note.delete",
    title: () => t("cmd.note.delete", "Move note to trash"),
    run: onSelected(trashNote),
    enabled: live,
  });
  registerCommand({
    id: "note.restore",
    title: () => t("cmd.note.restore", "Restore note from trash"),
    run: onSelected(restoreNote),
    enabled: () => selectedEntry()?.trashedAt != null,
  });
  registerCommand({
    id: "note.archive",
    title: () => t("cmd.note.archive", "Archive note"),
    run: onSelected(archiveNote),
    enabled: () => live() && !selectedEntry()!.archived && !selectedEntry()!.readOnly,
  });
  registerCommand({
    id: "note.unarchive",
    title: () => t("cmd.note.unarchive", "Unarchive note"),
    run: onSelected(unarchiveNote),
    enabled: () => live() && selectedEntry()!.archived && !selectedEntry()!.readOnly,
  });
  registerCommand({
    id: "note.pin",
    title: () =>
      selectedEntry()?.pinned ? t("cmd.note.unpin", "Unpin note") : t("cmd.note.pin", "Pin note"),
    run: onSelected((id) => setPinned(id, !selectedEntry()!.pinned)),
    enabled: () => live() && !selectedEntry()!.readOnly,
  });

  registerMenuItems("file", ["file.newNote"]);
  registerMenuItems(NOTES_MENU, [
    "note.pin",
    "note.archive",
    "note.unarchive",
    "-",
    "note.delete",
    "note.restore",
  ]);
}
