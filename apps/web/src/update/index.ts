import { t } from "../i18n";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { MENU } from "../commands/builtin";
import { checkForUpdates } from "./check";
import { getUpdateActions } from "./state";

export { UpdateBadge, UpdateDialog } from "./UpdateUi";
export { registerBeforeReload, watchUpdates } from "./check";
export { showStartFailure } from "./start-failure";
export { getUpdateState, setUpdateActions, setUpdateState } from "./state";

export function registerUpdateCommands(): void {
  registerCommand({
    id: "help.checkUpdates",
    title: () => t("cmd.help.checkUpdates", "Check for updates"),
    run: () => (getUpdateActions() ?? { check: checkForUpdates }).check(),
  });
  registerMenuItems(MENU.help, ["help.checkUpdates"]);
}
