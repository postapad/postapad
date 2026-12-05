// History commands in the shared registry (Notes menu, palette). They act on the selected note.
import { t } from "../i18n";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { NOTES_MENU } from "../notes/commands";
import { selectedEntry } from "../notes/store";
import { requestHistory } from "./request";
import { canChangeHistory, revisionBackend, snapshotNow } from "./state";

export function registerRevisionCommands(): void {
  registerCommand({
    id: "note.history",
    title: () => t("cmd.note.history", "Note history..."),
    enabled: () => revisionBackend() !== null && selectedEntry() !== undefined,
    run: () => {
      const e = selectedEntry();
      if (e) requestHistory({ id: e.id, opener: document.activeElement as HTMLElement | null });
    },
  });
  registerCommand({
    id: "note.snapshot",
    title: () => t("cmd.note.snapshot", "Save snapshot of note"),
    enabled: () => {
      const e = selectedEntry();
      return canChangeHistory() && e !== undefined && e.trashedAt === null;
    },
    run: async () => {
      const e = selectedEntry();
      if (e) await snapshotNow(e.id);
    },
  });
  registerMenuItems(NOTES_MENU, ["-", "note.history", "note.snapshot"]);
}
