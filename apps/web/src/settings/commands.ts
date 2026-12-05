// The settings dialog command: in the File menu and the command palette.
import { t } from "../i18n";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { setSettingsDialogOpen } from "./ui";

export function registerSettingsCommands(): void {
  registerCommand({
    id: "app.settings",
    title: () => t("cmd.app.settings", "Settings..."),
    shortcut: "Mod+,",
    run: () => setSettingsDialogOpen(true),
  });
  registerMenuItems("file", ["-", "app.settings"]);
}
