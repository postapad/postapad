import { MENU } from "../commands/builtin";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { t } from "../i18n";
import { setAboutOpen } from "./state";

/** Help > About Postapad…, the last Help entry. Call after every other Help entry is registered. */
export function registerAboutCommands(): void {
  registerCommand({
    id: "help.about",
    title: () => t("cmd.help.about", "About Postapad…"),
    run: () => setAboutOpen(true),
  });
  registerMenuItems(MENU.help, ["-", "help.about"]);
}
