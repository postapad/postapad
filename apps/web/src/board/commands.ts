// Commands of the sticky board: show or hide it, the way back from a note, and putting notes on it or taking them
// off (Notes menu, palette; the note menu in the sidebar uses the same functions).
import { t } from "../i18n";
import { MENU } from "../commands/builtin";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { NOTES_MENU } from "../notes/commands";
import { allEntries, selectedEntry } from "../notes/store";
import { boardAvailable } from "./device";
import { boardEntries } from "./entries";
import {
  addToBoard,
  backToBoard,
  getSelection,
  groupSelection,
  isBoardVisible,
  positionStore,
  removeFromBoard,
  resetZoom,
  startConnect,
  toggleBoard,
  ungroupSelection,
} from "./store";

export const BACK_TO_BOARD_SHORTCUT = "Mod+Alt+B";
export const GROUP_SHORTCUT = "Mod+Alt+G";
export const UNGROUP_SHORTCUT = "Mod+Alt+Shift+G";

const target = () => {
  const e = selectedEntry();
  return e?.trashedAt === null && !e.archived ? e : undefined;
};
const visibleSelection = (): Set<string> => {
  const st = positionStore();
  const shown = new Set(boardEntries(allEntries(), st.get()).map((e) => e.id));
  return new Set([...getSelection()].filter((id) => shown.has(id)));
};

export function registerBoardCommands(): void {
  registerCommand({
    id: "view.toggleBoard",
    title: () => t("cmd.view.toggleBoard", "Show sticky board"),
    checked: isBoardVisible,
    enabled: boardAvailable,
    run: toggleBoard,
  });
  registerCommand({
    id: "view.backToBoard",
    title: () => t("cmd.view.backToBoard", "Back to board"),
    shortcut: BACK_TO_BOARD_SHORTCUT,
    enabled: () => boardAvailable() && !isBoardVisible(),
    run: backToBoard,
  });
  registerCommand({
    id: "note.addToBoard",
    title: () => t("cmd.note.addToBoard", "Add to board"),
    enabled: () => boardAvailable() && !!target() && !positionStore().has(target()!.id),
    run: () => addToBoard(target()!.id),
  });
  registerCommand({
    id: "note.removeFromBoard",
    title: () => t("cmd.note.removeFromBoard", "Remove from board"),
    enabled: () => boardAvailable() && !!target() && positionStore().has(target()!.id),
    run: () => removeFromBoard(target()!.id),
  });
  registerCommand({
    id: "board.group",
    title: () => t("cmd.board.group", "Group selected stickers"),
    shortcut: GROUP_SHORTCUT,
    noForward: true, // a plugin frame may not trigger this shortcut
    enabled: () => isBoardVisible() && visibleSelection().size >= 2,
    run: () => groupSelection(visibleSelection()),
  });
  registerCommand({
    id: "board.ungroup",
    title: () => t("cmd.board.ungroup", "Ungroup selected stickers"),
    shortcut: UNGROUP_SHORTCUT,
    noForward: true, // a plugin frame may not trigger this shortcut
    enabled: () => isBoardVisible() && visibleSelection().size > 0,
    run: ungroupSelection,
  });
  registerCommand({
    id: "board.connect",
    title: () => t("cmd.board.connect", "Connect sticker to…"),
    description: () =>
      t(
        "cmd.board.connect.desc",
        "Adds a link from the selected sticker's note to another sticker's note",
      ),
    enabled: () =>
      isBoardVisible() &&
      visibleSelection().size === 1 &&
      boardEntries(allEntries(), positionStore().get()).length >= 2,
    run: () => startConnect([...visibleSelection()][0] ?? null),
  });
  registerCommand({
    id: "board.zoomReset",
    title: () => t("cmd.board.zoomReset", "Reset board zoom (board focused)"),
    shortcut: "Mod+0",
    displayOnly: true, // handled by "Reset zoom", which resets the board when it has focus
    enabled: () => isBoardVisible(),
    run: resetZoom,
  });
  registerMenuItems(MENU.view, ["view.backToBoard", "view.toggleBoard", "board.zoomReset"]);
  registerMenuItems(NOTES_MENU, [
    "-",
    "note.addToBoard",
    "note.removeFromBoard",
    "board.group",
    "board.ungroup",
    "board.connect",
  ]);
}
