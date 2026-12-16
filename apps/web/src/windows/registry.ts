// Main-window side of the note windows: which notes are open in their own window (so the main editor leaves them
// alone), the remembered positions, opening and reopening windows, and gathering them.
//
// A note window holds the Web Lock `postapad:note-<id>` for as long as it lives, so the lock itself is the truth about
// "open": the main window learns of a new window from a message and then waits for that lock; the wait ends exactly
// when the window is gone (closed, crashed or the browser quit). Nothing is polled and no timer orders anything.
import { log } from "../debug/log";
import { getSettings } from "../settings/store";
import { openNote } from "../notes/store";
import { onWindowsMessage, postWindows } from "./channel";
import { expandMain } from "./detach";
import { raiseThisWindow } from "./raise";
import {
  DEFAULT_WINDOW,
  WINDOW_KEY_PREFIX,
  fitToArea,
  gatherLayout,
  noteIdOfLock,
  noteLockName,
  noteWindowName,
  noteWindowUrl,
  parseSavedWindow,
  serializeSavedWindow,
  windowKey,
  type SavedWindow,
  type WindowBounds,
} from "./route";

const open = new Set<string>();
const listeners = new Set<() => void>();
const handles = new Map<string, Window>();
let started = false;
let ready: Promise<void> = Promise.resolve();

/** Web Locks, where the browser has them. */
const locksApi = (): LockManager | undefined => (navigator as { locks?: LockManager }).locks;

const notify = (): void => listeners.forEach((fn) => fn());
export function subscribeOpenWindows(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
/** The note is being edited in its own window. */
export const isOpenInWindow = (noteId: string): boolean => open.has(noteId.toUpperCase());
export const openWindowCount = (): number => open.size;
export const openWindowIds = (): string[] => [...open];

/** Note windows need real windows (a desktop pointer) and Web Locks to say who edits a note. */
export function windowsAvailable(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (!locksApi()) return false;
  return !(typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches);
}

/** Starts following a window that holds the lock of `id`; ends when that lock is released. */
function follow(id: string): void {
  const locks = locksApi();
  if (open.has(id) || !locks) return;
  open.add(id);
  notify();
  // A steal never rejects a request that is still waiting (only a held one), so the only rejection is this page
  // going away. Asking again then would loop without end and keep the page from unloading (seen in WebKit).
  locks
    .request(noteLockName(id), { mode: "shared" }, () => undefined)
    .then(
      () => {
        open.delete(id);
        handles.delete(id);
        notify();
      },
      () => undefined,
    );
}

/**
 * A note window took the note's edit lock (the handoff already wrote what this window held): follow it, so the end of
 * that window is noticed.
 */
function onOpen(id: string): void {
  follow(id);
}

/** Main window start: follow windows that already exist (a reload) and answer note windows. */
export function startWindowRegistry(): void {
  if (started) return;
  started = true;
  onWindowsMessage((m) => {
    if (m.type === "open") onOpen(m.noteId);
    else if (m.type === "show") {
      expandMain(); // a link clicked in a note window shows its note here, even when only the sidebar was left
      void openNote(m.noteId);
      raiseThisWindow();
    }
  });
  const locks = locksApi();
  if (!locks) return;
  ready = locks.query().then((q) => {
    for (const l of q.held ?? []) {
      const id = l.name === undefined ? null : noteIdOfLock(l.name);
      if (id) follow(id);
    }
  });
}
/**
 * Asks every note window of this profile to save and close and resolves when their note locks are gone (the lock
 * release is the acknowledgement). The cap only keeps a window that never answers from blocking the caller.
 */
export async function closeNoteWindows(capMs = 8000): Promise<void> {
  await ready;
  if (open.size === 0) return;
  await new Promise<void>((resolve) => {
    const done = (): void => {
      off();
      clearTimeout(timer);
      resolve();
    };
    const off = subscribeOpenWindows(() => {
      if (open.size === 0) done();
    });
    const timer = setTimeout(done, capMs);
    postWindows({ type: "close" });
  });
}
export const windowRegistryReady = (): Promise<void> => ready;

// ---- remembered windows ----

export function readSavedWindows(): SavedWindow[] {
  const out: SavedWindow[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k?.startsWith(WINDOW_KEY_PREFIX)) continue;
      const w = parseSavedWindow(k.slice(WINDOW_KEY_PREFIX.length), localStorage.getItem(k));
      if (w) out.push(w);
    }
  } catch {
    // storage unavailable: nothing is remembered
  }
  return out.sort((a, b) => a.noteId.localeCompare(b.noteId));
}
export function saveWindowBounds(noteId: string, b: WindowBounds): void {
  try {
    localStorage.setItem(windowKey(noteId), serializeSavedWindow(b));
  } catch {
    // storage full or unavailable: the position is simply not remembered
  }
}
export function forgetWindow(noteId: string): void {
  try {
    localStorage.removeItem(windowKey(noteId));
  } catch {
    // nothing to forget
  }
}

/** Remembered windows that are not open now. */
export const reopenable = (): SavedWindow[] =>
  readSavedWindows().filter((w) => !open.has(w.noteId));

// ---- opening, focusing, reopening, gathering ----

/**
 * Opens (or brings forward) the window of a note. Runs `window.open` synchronously: call it straight from the click,
 * key or menu handler, never after an await. False when the browser refused the window.
 */
export function openNoteWindow(noteId: string, at?: WindowBounds): boolean {
  const id = noteId.toUpperCase();
  const known = handles.get(id);
  // With "edit one note in several windows" on, a note already in a window gets one more window (it joins the first).
  const another =
    getSettings().windowsShareNotes && ((known !== undefined && !known.closed) || open.has(id));
  if (!another && known && !known.closed) {
    known.focus();
    return true;
  }
  if (!another && open.has(id)) {
    postWindows({ type: "focus", noteId: id }); // opened by an earlier page load: it brings itself forward
    return true;
  }
  const base = new URL(import.meta.env.BASE_URL, window.location.origin).toString();
  const reuse = reusableWindow(id);
  if (reuse) {
    showNoteIn(reuse.window, reuse.id, id, base);
    handles.delete(reuse.id);
    handles.set(id, reuse.window);
    reuse.window.focus();
    return true;
  }
  const size = at ?? { x: window.screenX + 48, y: window.screenY + 48, ...DEFAULT_WINDOW };
  const features = `popup=yes,left=${Math.round(size.x)},top=${Math.round(size.y)},width=${Math.round(size.w)},height=${Math.round(size.h)}`;
  const name = another ? `${noteWindowName(id)}-${String(Date.now())}` : noteWindowName(id);
  const w = window.open(noteWindowUrl(base, { noteId: id }), name, features);
  log.info("window", "open note window", { noteId: id, opened: w !== null });
  if (!w) return false;
  if (!another) handles.set(id, w);
  return true;
}

/** Loads a note's window address into an existing window of this app (it saves and lets go of its old note first). */
function showNoteIn(w: Window, oldId: string, id: string, base: string): void {
  forgetWindow(oldId); // the window no longer shows that note: it is not offered for "reopen"
  w.name = noteWindowName(id); // opening this note again addresses the same window
  w.location.replace(noteWindowUrl(base, { noteId: id }));
}

/**
 * With "Reuse one window" a note that opens in its own window takes the window that is open already instead of
 * making another. Only a window this page opened can be reused (it holds the handle); with none, a new one opens.
 */
function reusableWindow(except: string): { id: string; window: Window } | null {
  if (getSettings().noteWindowMode !== "reuse") return null;
  let found: { id: string; window: Window } | null = null;
  for (const [id, w] of handles) {
    if (id !== except && !w.closed) found = { id, window: w }; // the most recently opened one
  }
  return found;
}

/** An empty window kept for a note that is being created (see `reserveNoteWindow`). */
export interface NoteWindowSlot {
  /** Loads the note's window into it (an address of this app only). Nothing when the user closed it meanwhile. */
  show(noteId: string): void;
  /** Closes it (the note could not be made). */
  cancel(): void;
}

/**
 * Opens an empty window straight from the click, for a note that exists only after an await: a browser lets only a
 * click open a window. `show` then loads the note's own window address into it. Null when the browser refused it.
 */
export function reserveNoteWindow(): NoteWindowSlot | null {
  const reuse = reusableWindow("");
  if (reuse) {
    let used = false;
    return {
      show(noteId) {
        const id = noteId.toUpperCase();
        if (used || reuse.window.closed) return;
        used = true;
        const base = new URL(import.meta.env.BASE_URL, window.location.origin).toString();
        showNoteIn(reuse.window, reuse.id, id, base);
        handles.delete(reuse.id);
        handles.set(id, reuse.window);
        reuse.window.focus();
      },
      cancel() {
        // nothing was opened
      },
    };
  }
  const size = { x: window.screenX + 48, y: window.screenY + 48, ...DEFAULT_WINDOW };
  const features = `popup=yes,left=${Math.round(size.x)},top=${Math.round(size.y)},width=${Math.round(size.w)},height=${Math.round(size.h)}`;
  const w = window.open("about:blank", "", features);
  if (!w) return null;
  return {
    show(noteId) {
      if (w.closed) return;
      const id = noteId.toUpperCase();
      const base = new URL(import.meta.env.BASE_URL, window.location.origin).toString();
      w.name = noteWindowName(id); // opening this note again addresses the same window
      w.location.replace(noteWindowUrl(base, { noteId: id }));
      handles.set(id, w);
    },
    cancel() {
      w.close();
    },
  };
}

/** Reopens the remembered windows at their last positions. Returns how many the browser refused. */
export function reopenWindows(): number {
  const area = screenArea();
  let refused = 0;
  for (const w of reopenable()) {
    if (!openNoteWindow(w.noteId, fitToArea(w, area))) refused++;
  }
  return refused;
}

function screenArea(): WindowBounds {
  const s = window.screen as Screen & { availLeft?: number; availTop?: number };
  return { x: s.availLeft ?? 0, y: s.availTop ?? 0, w: s.availWidth, h: s.availHeight };
}

/**
 * Brings every window of this profile to the front: the desktop app raises each one above other apps' windows (each
 * asks its own shell); a browser lets only a window this page opened (and only from the user's click) take the focus,
 * so there it is best effort and the operating system may leave a window where it is.
 */
function raiseAll(): void {
  postWindows({ type: "raise" });
  for (const w of handles.values()) {
    try {
      if (!w.closed) w.focus();
    } catch {
      // a window the browser does not let a script focus
    }
  }
  raiseThisWindow();
}

/** Moves every note window of this session next to this window. Returns how many windows were asked to move. */
export function gatherWindows(): number {
  raiseAll();
  const saved = new Map(readSavedWindows().map((w) => [w.noteId, w]));
  const ids = openWindowIds().sort();
  if (ids.length === 0) return 0; // the raise above already reached the sidebar and group windows
  const sizes = ids.map((id) => {
    const s = saved.get(id);
    return { w: s?.w ?? DEFAULT_WINDOW.w, h: s?.h ?? DEFAULT_WINDOW.h };
  });
  const main: WindowBounds = {
    x: window.screenX,
    y: window.screenY,
    w: window.outerWidth,
    h: window.outerHeight,
  };
  const layout = gatherLayout(main, screenArea(), sizes);
  const slots: Record<string, WindowBounds> = {};
  ids.forEach((id, i) => (slots[id] = layout[i]!));
  postWindows({ type: "gather", slots });
  return ids.length;
}
