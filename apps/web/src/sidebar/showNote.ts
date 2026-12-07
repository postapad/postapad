// Picking a note in the sidebar always lands in the editor: an overlay over it (Labels, Checkboxes, Graph, Split
// view, Board) is closed first, even when the picked note is the one already open. A main window whose note moved
// into its own window (only the sidebar left) comes back.
import { setBoardVisible } from "../board/store";
import { openNote } from "../notes/store";
import { closeViews } from "../views/store";
import { expandMain } from "../windows/detach";

export function showNoteInEditor(id: string): void {
  expandMain(); // a main window left with only the sidebar widens again to show the note
  closeViews();
  setBoardVisible(false);
  void openNote(id);
}
