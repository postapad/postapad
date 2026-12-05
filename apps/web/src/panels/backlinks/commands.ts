// The command that shows or hides the backlinks panel (View menu, palette).
import { t } from "../../i18n";
import { MENU } from "../../commands/builtin";
import { registerCommand, registerMenuItems } from "../../commands/registry";
import { isBacklinksVisible, toggleBacklinks } from "./store";

export function registerBacklinksCommands(): void {
  registerCommand({
    id: "view.toggleBacklinks",
    title: () => t("cmd.view.toggleBacklinks", "Show backlinks"),
    checked: isBacklinksVisible,
    run: toggleBacklinks,
  });
  registerMenuItems(MENU.view, ["-", "view.toggleBacklinks"]);
}
