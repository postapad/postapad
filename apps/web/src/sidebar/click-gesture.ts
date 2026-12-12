// A single click on a note opens it in place; a double click gives the note its own window instead. Both events
// reach the row, and the first click of a double click would open the note here first (and close the note that was
// open). So a mouse click waits a moment: a second click cancels the wait and the double click acts alone.
// A click from the keyboard (Enter or Space on the row: `detail` is 0) acts at once.
// The wait ends early when the user does anything but press the same row again (a press elsewhere, a key): the
// click already happened, so it must act before whatever follows (opening a view, say) rather than after it.

/** How long a single click waits for a second one. */
export const DOUBLE_CLICK_MS = 240;

interface Pending {
  key: string;
  timer: ReturnType<typeof setTimeout>;
  run: () => void;
  /** The clicked row: a press inside it is the second half of a double click. */
  row: Element | null;
}
let pending: Pending | null = null;

function onPointerDown(ev: Event): void {
  const row = pending?.row;
  if (row && ev.target instanceof Node && row.contains(ev.target)) return;
  flushSingleClick();
}
const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta"]);
function onKeyDown(ev: KeyboardEvent): void {
  if (!MODIFIERS.has(ev.key)) flushSingleClick();
}
function watch(on: boolean): void {
  if (typeof document === "undefined") return;
  if (on) {
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
  } else {
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("keydown", onKeyDown, true);
  }
}

function clear(): Pending | null {
  const p = pending;
  if (!p) return null;
  pending = null;
  clearTimeout(p.timer);
  watch(false);
  return p;
}

/** Runs the waiting single click now (another row was clicked meanwhile). */
export function flushSingleClick(): void {
  clear()?.run();
}

/** Drops the waiting single click (the double click takes over). */
export function cancelSingleClick(): void {
  clear();
}

/** Call from `onClick` with the clicked note's key and what a single click does. */
export function singleClick(
  e: { detail: number; currentTarget?: EventTarget | null },
  key: string,
  run: () => void,
): void {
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
    clear();
    run();
  }, DOUBLE_CLICK_MS);
  const row =
    typeof Element !== "undefined" && e.currentTarget instanceof Element ? e.currentTarget : null;
  pending = { key, timer, run, row };
  watch(true);
}
