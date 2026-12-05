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
  toggleBoard,
  ungroupSelection,
} from "./store";

export const BACK_TO_BOARD_SHORTCUT = "Mod+Alt+B";

const target = () => {
  const e = selectedEntry();
  return e && e.trashedAt === null && !e.archived ? e : undefined;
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
    enabled: () => isBoardVisible() && visibleSelection().size >= 2,
    run: () => groupSelection(visibleSelection()),
  });
  registerCommand({
    id: "board.ungroup",
    title: () => t("cmd.board.ungroup", "Ungroup selected stickers"),
    enabled: () => isBoardVisible() && visibleSelection().size > 0,
    run: ungroupSelection,
  });
  registerMenuItems(MENU.view, ["view.backToBoard", "view.toggleBoard"]);
  registerMenuItems(NOTES_MENU, ["-", "note.addToBoard", "note.removeFromBoard"]);
}
