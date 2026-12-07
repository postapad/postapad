import { registerCommand, registerMenuItems } from "../../commands/registry";
import { t } from "../../i18n";
import { NOTES_MENU } from "../../notes/commands";
import { gitBackupAvailable } from "../available";
import { requestSyncReport } from "./request";

export function registerConflictCommands(): void {
  registerCommand({
    id: "git.report",
    title: () => t("cmd.git.report", "Sync report and conflicts..."),
    enabled: () => gitBackupAvailable(),
    run: requestSyncReport,
  });
  registerMenuItems(NOTES_MENU, ["git.report"]);
}
