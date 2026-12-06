// The command that shows or hides the outline panel (View menu, palette). No default shortcut: Mod+Shift+O is a
// browser chord.
import { t } from "../../i18n";
import { MENU } from "../../commands/builtin";
import { registerCommand, registerMenuItems } from "../../commands/registry";
import { isOutlineVisible, toggleOutline } from "./store";

export function registerOutlineCommands(): void {
  registerCommand({
    id: "view.outline",
    title: () => t("cmd.view.outline", "Show outline"),
    checked: isOutlineVisible,
    run: toggleOutline,
  });
  registerMenuItems(MENU.view, ["view.outline"]);
}
