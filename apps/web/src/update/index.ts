import { t } from "../i18n";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { MENU } from "../commands/builtin";
import { checkAll } from "./check";

export { UpdateBadge, UpdateDialog } from "./UpdateUi";
export { registerBeforeReload, watchUpdates } from "./check";
export { showStartFailure } from "./start-failure";
export { getUpdateState, setUpdateActions, setUpdateState } from "./state";

export function registerUpdateCommands(): void {
  registerCommand({
    id: "help.checkUpdates",
    title: () => t("cmd.help.checkUpdates", "Check for updates"),
    run: () => checkAll(),
  });
  registerMenuItems(MENU.help, ["help.checkUpdates"]);
}
