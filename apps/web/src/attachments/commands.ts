// "Attach file…": Insert menu, command palette and (in EditorPane) the toolbar button and the drop onto the editor.
import { t } from "../i18n";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { INSERT_MENU } from "../shell/commands-links";
import { canAttachFile, pickFilesToAttach } from "./attach";

export const ATTACH_COMMAND = "insert.attachFile";

export function registerAttachmentCommands(): void {
  registerCommand({
    id: ATTACH_COMMAND,
    title: () => t("cmd.insert.attachFile", "Attach file…"),
    enabled: canAttachFile,
    run: pickFilesToAttach,
  });
  registerMenuItems(INSERT_MENU, [ATTACH_COMMAND]);
}
