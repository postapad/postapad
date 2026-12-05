// The command that shows or hides the sticky board (View menu, palette).
import { t } from "../i18n";
import { MENU } from "../commands/builtin";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { boardAvailable } from "./device";
import { isBoardVisible, toggleBoard } from "./store";

export function registerBoardCommands(): void {
  registerCommand({
    id: "view.toggleBoard",
    title: () => t("cmd.view.toggleBoard", "Show sticky board"),
    checked: isBoardVisible,
    enabled: boardAvailable,
    run: toggleBoard,
  });
  registerMenuItems(MENU.view, ["view.toggleBoard"]);
}
