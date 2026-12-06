// The cat's registrations: commands for the palette and the View menu.
import { t } from "../i18n";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { emitCat } from "./bus";
import { isCatEnabled, setCatEnabled } from "./enabled";

export function registerCatCommands(): void {
  registerCommand({
    id: "view.toggleCat",
    title: () => t("cmd.view.toggleCat", "Toggle cat"),
    checked: isCatEnabled,
    run: () => setCatEnabled(!isCatEnabled()),
  });
  registerCommand({
    id: "view.summonCat",
    title: () => t("cmd.view.summonCat", "Summon cat"),
    enabled: isCatEnabled,
    run: () => emitCat("summon"),
  });
  registerCommand({
    id: "view.feedCat",
    title: () => t("cmd.view.feedCat", "Feed cat"),
    enabled: isCatEnabled,
    run: () => emitCat("feed"),
  });
  registerMenuItems("view", ["-", "view.toggleCat", "view.summonCat", "view.feedCat"]);
}
