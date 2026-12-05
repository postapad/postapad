// "Attach file…": Insert menu, command palette and (in EditorPane) the toolbar button and the drop onto the editor.
import { t } from "../i18n";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { INSERT_MENU } from "../shell/commands-links";
import { registerChipProvider } from "../editor/embed/embed-host";
import { createChip } from "./chip";
import { shouldShowChip } from "./kinds";
import { canAttachFile, pickFilesToAttach } from "./attach";

export const ATTACH_COMMAND = "insert.attachFile";

export function registerAttachmentCommands(): void {
  // The embed box asks this for every attachment it is about to show (see EmbedHost.chipFor).
  registerChipProvider((name, size, type, binary) =>
    binary || shouldShowChip(name, size, type)
      ? (doc, file, host) => createChip(doc, file, host)
      : null,
  );
  registerCommand({
    id: ATTACH_COMMAND,
    title: () => t("cmd.insert.attachFile", "Attach file…"),
    enabled: canAttachFile,
    run: pickFilesToAttach,
  });
  registerMenuItems(INSERT_MENU, [ATTACH_COMMAND]);
}
