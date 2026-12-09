// Main-window side of the sidebar in a window of its own. While that window lives, this window shows only the editor
// (and its views and docks): a note picked over there opens here ("show", answered by windows/registry.ts), and the
// note shown here is told to the window so its list marks it. The window's Web Lock is the truth about "open"
// (windows/pane-host.ts): the sidebar comes back here exactly when that window is gone, closed or crashed.
//
// The sidebar window reads and writes the notes itself, like a second tab of the app (per-note edit locks and the
// storage's change broadcast keep the two in step); it never takes the vault lock, which stays here.
import { PANE_WINDOWS_SHELL_API } from "@postapad/core";
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { IconButton } from "../icons/IconButton";
import { selectedId, subscribeNotes } from "../notes/store";
import { getPlatform } from "../platform";
import { names } from "../profiles/active";
import { showToast } from "../shell/toast";
import { onWindowsMessage, postWindows } from "./channel";
import { expandMain, isDetached, setDetachOpensOnly } from "./detach";
import { createPaneHost, forgetPaneBounds, paneWindowAvailable, readPaneBounds } from "./pane-host";
import { SIDEBAR_PANE, paneWindowUrl, type SidebarMessage, type WindowBounds } from "./route";
import { isSidebarWindow, setSidebarToggleElsewhere } from "./sidebar-mode";

/** The window's size when it first opens (later it comes back at its last place). */
export const SIDEBAR_WINDOW_SIZE = { w: 320, h: 720 } as const;

/** Keep in sync with NARROW in windows/detach.ts and the narrow-window breakpoint in shell.css. */
const NARROW = 700;
const narrow = (): boolean => typeof window !== "undefined" && window.innerWidth < NARROW;

const post = (msg: SidebarMessage): void => postWindows({ type: "sidebar", msg });

let open = false;
/** The lock was looked at once since this page started (the "reopen" offer waits for it). */
let checked = false;
let started = false;
/** This page is going away (reload or quit): a window that closes with it was not closed by the user. */
let leaving = false;
const listeners = new Set<() => void>();
const notify = (): void => listeners.forEach((fn) => fn());
const setOpen = (v: boolean): void => {
  if (v === open) return;
  open = v;
  notify();
};

export const isSidebarWindowOpen = (): boolean => open;
export function subscribeSidebarWindow(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

const host = createPaneHost({
  lockName: () => names().paneLock(SIDEBAR_PANE),
  windowName: () => names().paneWindowName(SIDEBAR_PANE),
  url: (base) => paneWindowUrl(base, SIDEBAR_PANE),
  size: SIDEBAR_WINDOW_SIZE,
  onOpen() {
    setOpen(true);
    // A note that had moved into its own window left only the sidebar here: the sidebar is over there now.
    if (isDetached()) expandMain();
    post({ kind: "main-here" });
    post({ kind: "selected", noteId: selectedId() });
  },
  onEnded() {
    // Nothing follows the window besides the open flag.
  },
  onClosedByWindow() {
    if (leaving) return; // the app is closing: the window is offered again next time
    // Closed by the user (its close button or "Attach back"), or it crashed: the sidebar is here again.
    setOpen(false);
    forgetPaneBounds(SIDEBAR_PANE);
  },
  onAbsentAtStart() {
    checked = true; // remembered bounds say it was open last time: the Reopen bar offers it
    notify();
    // The desktop app opens its windows without a click (the shell allows it; a browser does not).
    if (getPlatform().desktop && offerNow()) openSidebarWindow();
  },
  onFoundAtStart(h) {
    checked = true;
    h.follow();
    notify();
  },
  isOpen: () => open,
  postGone: () => {
    leaving = true;
    post({ kind: "main-gone" });
  },
});

function onMessage(m: SidebarMessage): void {
  if (m.kind === "hello") host.hello();
  // The other kinds are for the window.
}

/** Main window start: find a sidebar window that is already open (this window reloaded) and answer it. */
export function startSidebarWindowHost(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  onWindowsMessage((m) => {
    if (m.type === "sidebar") onMessage(m.msg);
  });
  // With the sidebar elsewhere, a detached note leaves the editor here (there is no sidebar to shrink to).
  setDetachOpensOnly(() => open);
  // The sidebar button (and Ctrl+\) brings the sidebar window forward while the sidebar is there.
  setSidebarToggleElsewhere(() => {
    if (!open) return false;
    focusSidebarWindow();
    return true;
  });
  // The window marks the note shown here.
  let last = selectedId();
  subscribeNotes(() => {
    const id = selectedId();
    if (id === last) return;
    last = id;
    if (open) post({ kind: "selected", noteId: id });
  });
  host.start();
  if (typeof navigator === "undefined" || !(navigator as { locks?: LockManager }).locks)
    checked = true;
}

/** An older desktop shell refuses `?view=pane` windows: the sidebar then stays here. */
const shellOpensPaneWindows = (): boolean => {
  const desktop = getPlatform().desktop;
  return !desktop || desktop.shellApi >= PANE_WINDOWS_SHELL_API;
};

/** The sidebar can go to its own window here (a desktop pointer, Web Locks, a window wide enough). */
export const sidebarWindowAvailable = (): boolean =>
  !isSidebarWindow() && paneWindowAvailable() && !narrow() && shellOpensPaneWindows();

/** Where the window opens the first time: just left of this window when there is room, else over its left edge. */
function firstPlace(): WindowBounds {
  const s = window.screen as Screen & { availLeft?: number; availTop?: number };
  const left = s.availLeft ?? 0;
  const w = SIDEBAR_WINDOW_SIZE.w;
  const x = window.screenX - w >= left ? window.screenX - w : window.screenX;
  return { x, y: window.screenY, w, h: Math.max(SIDEBAR_WINDOW_SIZE.h, window.outerHeight) };
}

/**
 * Opens the sidebar in its own window (or brings it forward). Runs `window.open` synchronously: call it straight from
 * the click, key or menu handler, never after an await.
 */
export function openSidebarWindow(): boolean {
  if (open) {
    post({ kind: "focus" });
    host.focus();
    return true;
  }
  if (!sidebarWindowAvailable()) return false;
  if (!host.open(readPaneBounds(SIDEBAR_PANE) ?? firstPlace())) {
    showToast(
      t("sidebar.window.blocked", "Allow pop-ups for this site to open the sidebar window."),
      undefined,
      5000,
    );
    return false;
  }
  return true;
}

/** Brings the sidebar window forward (the sidebar button and Ctrl+\ while the sidebar is over there). */
export function focusSidebarWindow(): void {
  post({ kind: "focus" });
  host.focus();
}

/** Puts the sidebar back in this window and closes its window. */
export function closeSidebarWindow(): void {
  if (!open) return;
  host.markClosing();
  setOpen(false);
  forgetPaneBounds(SIDEBAR_PANE);
  post({ kind: "close" });
}

/** Forgets that the sidebar window was open last time (the Reopen bar's Dismiss). */
export function dismissSidebarWindow(): void {
  forgetPaneBounds(SIDEBAR_PANE);
  notify();
}

const offerNow = (): boolean =>
  !open && checked && readPaneBounds(SIDEBAR_PANE) !== null && sidebarWindowAvailable();

export interface SidebarWindowState {
  open: boolean;
  /** The sidebar was in its own window last time and is not open now. */
  offer: boolean;
}

export function useSidebarWindowState(): SidebarWindowState {
  const [, bump] = useState(0);
  useEffect(() => {
    const fn = (): void => bump((n) => n + 1);
    const off = subscribeSidebarWindow(fn);
    fn(); // a change between the first render and this subscription
    return off;
  }, []);
  return { open, offer: offerNow() };
}

/** The button in the sidebar's head: move the sidebar into a window. Hidden where windows are not available. */
export function SidebarDetachButton() {
  useLang();
  useSidebarWindowState();
  if (!sidebarWindowAvailable()) return null;
  const label = t("cmd.window.detachSidebar", "Open sidebar in its own window");
  return (
    <IconButton
      icon="popout"
      label={label}
      data-testid="sidebar-detach"
      onClick={() => {
        openSidebarWindow(); // synchronous: the browser lets a click open a window only straight away
      }}
    />
  );
}

/** Test hook: forget the module state. */
export function resetSidebarHostForTests(): void {
  open = false;
  checked = false;
  started = false;
  leaving = false;
  host.reset();
  listeners.clear();
}
