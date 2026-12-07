import { registerCommand, registerMenuItems } from "../../commands/registry";
import { t } from "../../i18n";
import { NOTES_MENU } from "../../notes/commands";
import { selectedEntry } from "../../notes/store";
import { gitBackupAvailable } from "../available";
import { requestRepoHistory } from "./request";

export function registerRepoHistoryCommands(): void {
  registerCommand({
    id: "git.noteHistory",
    title: () => t("cmd.git.noteHistory", "Repository history of note..."),
    enabled: () => gitBackupAvailable() && selectedEntry() !== undefined,
    run: () => {
      const e = selectedEntry();
      if (e)
        requestRepoHistory({
          kind: "note",
          id: e.id,
          opener: document.activeElement as HTMLElement | null,
        });
    },
  });
  registerCommand({
    id: "git.recover",
    title: () => t("cmd.git.recover", "Restore a note from the repository..."),
    enabled: () => gitBackupAvailable(),
    run: () =>
      requestRepoHistory({ kind: "recover", opener: document.activeElement as HTMLElement | null }),
  });
  registerMenuItems(NOTES_MENU, ["git.noteHistory", "git.recover"]);
}
