// Picking a note in the sidebar always lands in the editor: an overlay over it (Labels, Checkboxes, Graph, Split
// view, Board) is closed first, even when the picked note is the one already open. A main window whose note moved
// into its own window (only the sidebar left) comes back.
import { setBoardVisible } from "../board/store";
import { getEntry, openNote, selectedId } from "../notes/store";
import { closeViews } from "../views/store";
import { canDetach, detachNote, expandMain } from "../windows/detach";

/** In the sidebar's own window the note opens in the main window instead (windows/sidebar-window.tsx). */
let redirect: ((id: string) => boolean) | null = null;
export function setShowNoteRedirect(fn: (id: string) => boolean): void {
  redirect = fn;
}

/** The last note shown by a click, and the one that was open before it (a double click puts that one back). */
let last: { id: string; before: string | null; opened: Promise<unknown>; at: number } | null = null;
/** A double click is two clicks and a dblclick within this time. */
const DOUBLE_MS = 1500;

export function showNoteInEditor(id: string): void {
  if (redirect?.(id)) return;
  const before = selectedId();
  expandMain(); // a main window left with only the sidebar widens again to show the note
  closeViews();
  setBoardVisible(false);
  last = { id, before, opened: openNote(id), at: Date.now() };
  void last.opened;
}

/**
 * Double click on a note: it gets its own window. The first click already opened the note here at once, so the note
 * that was open before it is put back (unless it is gone, like an untouched new note that was discarded). An overlay
 * over the editor (dashboard, Labels, Board...) is dismissed first; where the note cannot move into a window of its
 * own it stays open here.
 */
export function openNoteOnDoubleClick(id: string): void {
  closeViews();
  setBoardVisible(false);
  const click =
    last?.id.toUpperCase() === id.toUpperCase() && Date.now() - last.at < DOUBLE_MS ? last : null;
  last = null;
  const back =
    click?.before && click.before.toUpperCase() !== id.toUpperCase() ? click.before : null;
  if (canDetach(id) && detachNote(id, back)) {
    if (back && click)
      void click.opened
        .catch(() => undefined)
        .then(() => {
          const e = getEntry(back);
          if (e?.trashedAt === null) return openNote(back);
          return undefined;
        })
        .catch((err: unknown) => console.warn("could not put the note back", err));
    return;
  }
  showNoteInEditor(id);
}
