// A single click on a note opens it in place; a double click gives the note its own window instead. Both events
// reach the row, and the first click of a double click would open the note here first (and close the note that was
// open). So a mouse click waits a moment: a second click cancels the wait and the double click acts alone.
// A click from the keyboard (Enter or Space on the row: `detail` is 0) acts at once.

/** How long a single click waits for a second one. */
export const DOUBLE_CLICK_MS = 240;

let pending: { key: string; timer: ReturnType<typeof setTimeout>; run: () => void } | null = null;

/** Runs the waiting single click now (another row was clicked meanwhile). */
export function flushSingleClick(): void {
  const p = pending;
  if (!p) return;
  pending = null;
  clearTimeout(p.timer);
  p.run();
}

/** Drops the waiting single click (the double click takes over). */
export function cancelSingleClick(): void {
  if (pending) clearTimeout(pending.timer);
  pending = null;
}

/** Call from `onClick` with the clicked note's key and what a single click does. */
export function singleClick(e: { detail: number }, key: string, run: () => void): void {
  if (e.detail === 0) {
    flushSingleClick();
    run();
    return;
  }
  if (e.detail >= 2) {
    cancelSingleClick(); // the dblclick event follows and acts alone
    return;
  }
  if (pending && pending.key !== key) flushSingleClick();
  cancelSingleClick();
  const timer = setTimeout(() => {
    pending = null;
    run();
  }, DOUBLE_CLICK_MS);
  pending = { key, timer, run };
}
