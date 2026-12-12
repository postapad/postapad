// Picking a note in the sidebar always lands in the editor: an overlay over it (Labels, Checkboxes, Graph, Split
// view, Board) is closed first, even when the picked note is the one already open. A main window whose note moved
// into its own window (only the sidebar left) comes back.
import { setBoardVisible } from "../board/store";
import { openNote } from "../notes/store";
import { closeViews } from "../views/store";
import { canDetach, detachNote, expandMain } from "../windows/detach";

/** In the sidebar's own window the note opens in the main window instead (windows/sidebar-window.tsx). */
let redirect: ((id: string) => boolean) | null = null;
export function setShowNoteRedirect(fn: (id: string) => boolean): void {
  redirect = fn;
}

export function showNoteInEditor(id: string): void {
  if (redirect?.(id)) return;
  expandMain(); // a main window left with only the sidebar widens again to show the note
  closeViews();
  setBoardVisible(false);
  void openNote(id);
}

/**
 * Double click on a note: it gets its own window, without the single click's side effect (the note that was open
 * stays). An overlay over the editor (dashboard, Labels, Board...) is dismissed first; where the note cannot move
 * into a window of its own it opens in the main window instead.
 */
export function openNoteOnDoubleClick(id: string): void {
  closeViews();
  setBoardVisible(false);
  if (canDetach(id) && detachNote(id)) return;
  showNoteInEditor(id);
}
