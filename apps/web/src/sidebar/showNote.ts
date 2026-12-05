// Picking a note in the sidebar always lands in the editor: an overlay over it (Labels, Checkboxes, Graph, Split
// view, Board) is closed first, even when the picked note is the one already open.
import { setBoardVisible } from "../board/store";
import { openNote } from "../notes/store";
import { closeViews } from "../views/store";

export function showNoteInEditor(id: string): void {
  closeViews();
  setBoardVisible(false);
  void openNote(id);
}
