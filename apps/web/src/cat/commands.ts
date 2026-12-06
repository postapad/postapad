// The cat's registrations: one command (palette and View menu).
import { t } from "../i18n";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { isCatEnabled, setCatEnabled } from "./enabled";

export function registerCatCommands(): void {
  registerCommand({
    id: "view.toggleCat",
    title: () => t("cmd.view.toggleCat", "Toggle cat"),
    checked: isCatEnabled,
    run: () => setCatEnabled(!isCatEnabled()),
  });
  registerMenuItems("view", ["-", "view.toggleCat"]);
}
