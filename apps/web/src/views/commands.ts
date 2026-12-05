// Commands that open the cross-note views (menu, palette).
import { t } from "../i18n";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { NOTES_MENU } from "../notes/commands";
import { openView } from "./store";

export function registerViewCommands(): void {
  registerCommand({
    id: "view.labels",
    title: () => t("cmd.view.labels", "Show labels from all notes"),
    run: () => openView("labels"),
  });
  registerCommand({
    id: "view.checkboxes",
    title: () => t("cmd.view.checkboxes", "Show checkboxes from all notes"),
    run: () => openView("checkboxes"),
  });
  registerMenuItems(NOTES_MENU, ["-", "view.labels", "view.checkboxes"]);
}
