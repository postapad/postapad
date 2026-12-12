// Detaching a note: the note moves into its own window and the main window keeps only the sidebar (and shrinks to
// it where the browser lets a page size its window: an installed app window or the desktop shell). Picking a note
// again brings the main window back: it widens sideways to its earlier size and the editor slides in.
//
// The state flips at once and is the only truth; the window size and the motion are decoration that follow it.
// Nothing waits for an animation, and a newer detach or expand simply replaces the running one.
import { getEntry, selectedId, subscribeNotes } from "../notes/store";
import { isBoardVisible, subscribeBoard } from "../board/store";
import { getOpenView, subscribeViews } from "../views/store";
import { openNoteInWindow } from "./commands";
import { windowsAvailable } from "./registry";

/** Keep in sync with the narrow-window breakpoint in shell.css (and narrowWindow() in Shell.tsx). */
const NARROW = 700;
/** The main window is never made narrower than this (the sidebar still fits its buttons). */
const MIN_SIDEBAR_WINDOW = 280;
const GROW_MS = 280;
/** A single click on a note may be the first half of a double click (which detaches again): the widening waits
 *  this long before it starts moving, so a double click does not make the window jump. Visual only. */
const GROW_DELAY_MS = 160;

let detached = false;
/**
 * Where this window has no sidebar to fall back to (the sidebar's own window), or its sidebar is in that window, a
 * detach only opens the note's window: nothing here shrinks to a sidebar.
 */
let opensOnly: () => boolean = () => false;
export function setDetachOpensOnly(fn: () => boolean): void {
  opensOnly = fn;
}
const listeners = new Set<() => void>();
/** The window size before it was shrunk to the sidebar (outer px), or null when it was not shrunk. */
let before: { w: number; h: number } | null = null;
let frame = 0;
let delay: ReturnType<typeof setTimeout> | undefined;
let following = false;
/** Outer width a widening is heading for, until its last step (null when none runs). */
let growTo: number | null = null;
/** The note that moved out last: its own (late) selection in this window does not bring the window back. */
let movedOut: string | null = null;
/** The note put back in this window after the double click that moved another one out: its selection does not bring the window back either. */
let putBack: string | null = null;

const notify = (): void => listeners.forEach((fn) => fn());
export const isDetached = (): boolean => detached;
export function subscribeDetached(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

const reducedMotion = (): boolean =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

function stopMotion(): void {
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  growTo = null;
  clearTimeout(delay);
  delay = undefined;
}

/** The inner width (CSS px of the window) the sidebar takes now. */
function sidebarInnerWidth(): number | null {
  const shell = document.querySelector<HTMLElement>(".shell");
  const side = document.querySelector<HTMLElement>(".shell-main > .sidebar");
  if (!shell || !side) return null;
  const sw = shell.getBoundingClientRect().width;
  const w = side.getBoundingClientRect().width;
  if (sw <= 0 || w <= 0) return null;
  // Both rectangles are in the same (zoomed) coordinates: the ratio gives the share of the window.
  return Math.round((w / sw) * window.innerWidth);
}

function resizeWidth(w: number): void {
  try {
    window.resizeTo(Math.round(w), window.outerHeight);
  } catch {
    // a browser tab may refuse: the layout alone shows the change
  }
}

/** Shrinks the window to the sidebar where the browser allows it; remembers the size to go back to. */
function shrink(): void {
  stopMotion();
  const inner = sidebarInnerWidth();
  if (inner === null) return;
  const chrome = Math.max(0, window.outerWidth - window.innerWidth);
  const target = Math.max(MIN_SIDEBAR_WINDOW, inner) + chrome;
  if (target >= window.outerWidth - 40) return; // already about that narrow
  before ??= { w: window.outerWidth, h: window.outerHeight };
  resizeWidth(target);
}

/** Widens the window back to its size before the detach (when it is still narrower), with a short ease-out. */
function grow(): void {
  stopMotion();
  const to = before;
  before = null;
  if (!to || window.outerWidth >= to.w - 40) return; // never shrunk, or the user widened it meanwhile
  growTo = to.w;
  if (reducedMotion()) {
    resizeWidth(to.w);
    frame = requestAnimationFrame(() => {
      frame = 0;
      growTo = null;
    });
    return;
  }
  const from = window.outerWidth;
  delay = setTimeout(() => {
    delay = undefined;
    const start = performance.now();
    const step = (now: number): void => {
      const p = Math.min(1, (now - start) / GROW_MS);
      const eased = 1 - Math.pow(1 - p, 3);
      resizeWidth(from + (to.w - from) * eased);
      frame = p < 1 ? requestAnimationFrame(step) : 0;
      if (p >= 1) growTo = null;
    };
    frame = requestAnimationFrame(step);
  }, GROW_DELAY_MS);
}

/** Whether the window is widening past the narrow layout (a pick in the sidebar must not put the sidebar away). */
export const growingWide = (): boolean =>
  growTo !== null && growTo - Math.max(0, window.outerWidth - window.innerWidth) > NARROW;

/** The note can move into its own window (same rule as "Open note in new window"). */
export function canDetach(noteId: string | null): boolean {
  if (noteId === null || !windowsAvailable()) return false;
  const e = getEntry(noteId);
  return e?.trashedAt === null && !e.readOnly;
}

/**
 * Moves a note into its own window and leaves the main window with only the sidebar. Call it straight from the
 * click, key or menu handler (the browser opens a window only inside the user's gesture). False when refused.
 */
export function detachNote(noteId: string, restore: string | null = null): boolean {
  if (opensOnly()) return openNoteInWindow(noteId);
  if (!openNoteInWindow(noteId)) return false;
  followShowing();
  movedOut = noteId.toUpperCase();
  putBack = restore?.toUpperCase() ?? null;
  if (!detached) {
    detached = true;
    notify();
  }
  shrink();
  return true;
}

/** Brings the main window back from sidebar-only: the layout returns at once, the window widens after it. */
export function expandMain(): void {
  if (!detached) return;
  detached = false;
  grow();
  const wide = growingWide();
  notify();
  // The editor slides in from the sidebar's edge (decoration only; the layout is already final).
  if (reducedMotion()) return;
  const pane = document.querySelector<HTMLElement>(".shell-main > .editor-pane");
  if (typeof pane?.animate !== "function") return;
  pane.animate(
    [
      { opacity: 0, transform: "translateX(-24px)", clipPath: "inset(0 100% 0 0)" },
      { opacity: 1, transform: "none", clipPath: "inset(0 0 0 0)" },
    ],
    {
      duration: wide ? GROW_MS + 60 : GROW_MS,
      delay: GROW_DELAY_MS,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      fill: "backwards",
    },
  );
}

/** Anything else shown in the main window (another note, the board, a view) brings it back too. */
function followShowing(): void {
  if (following) return;
  following = true;
  let note = selectedId();
  let board = isBoardVisible();
  let view = getOpenView();
  // The first click of a double click opens the note here and the second moves it out: that open may land after
  // the move, so the moved-out note's own selection is not a reason to come back.
  subscribeNotes(() => {
    const id = selectedId();
    if (id === note) return;
    note = id;
    if (id !== null && id.toUpperCase() !== movedOut && id.toUpperCase() !== putBack) expandMain();
  });
  subscribeBoard(() => {
    const v = isBoardVisible();
    if (v === board) return;
    board = v;
    if (v) expandMain();
  });
  subscribeViews(() => {
    const v = getOpenView();
    if (v === view) return;
    view = v;
    if (v !== null) expandMain();
  });
}
