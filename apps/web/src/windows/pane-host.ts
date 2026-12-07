// Main-window side of a pane that lives in a window of its own (the AI panel, the group view). The main window keeps
// the state and runs every action (one owner); the window shows a copy and sends the user's clicks back.
//
// The window holds a Web Lock while it lives, so the lock is the truth about "open" (as for note windows): this side
// follows it, and the wait ends exactly when the window is gone, closed or crashed. After the main window reloads it
// finds the lock held, follows it again and the pane sends its full state; before it goes away it tells the window to
// wait. Nothing is polled and no timer orders anything: the result never depends on timing. The pane-specific parts are the callbacks of the spec.
//
// Only one tab of a vault hosts pane windows: the one that holds the vault lock (the check is set at start). Another
// tab of the same vault never answers a pane window, so the window has exactly one main window; when the host tab goes
// away, the tab that takes the vault lock next finds the window and hosts it.
import { names } from "../profiles/active";
import { fitToArea, parseSavedBounds, serializeSavedWindow, type WindowBounds } from "./route";
import { windowsAvailable } from "./registry";

const locksApi = (): LockManager | undefined => (navigator as { locks?: LockManager }).locks;

export interface PaneHostSpec {
  /** The Web Lock the pane's window holds while it lives. */
  lockName(): string;
  /** The `window.open` target name (opening it again addresses the same window). */
  windowName(): string;
  /** The window's address, relative to the app's base address `base`. */
  url(base: string): string;
  /** The window's size when it opens, and where it goes (default: near the main window's right edge). */
  size: { readonly w: number; readonly h: number };
  /** The window is open: mark it so and send the pane's full state. Runs again when the window says hello once more. */
  onOpen(): void;
  /** The followed lock was released and not taken again: drop whatever followed the window. */
  onEnded(): void;
  /** The window went away on its own (closed by the user, "attach back", or crashed): the pane docks back. */
  onClosedByWindow(): void;
  /** At start the lock was not held: the window did not survive (the app was closed). */
  onAbsentAtStart(): void;
  /** At start the lock was held: this window reloaded. Follow it with `host.follow()`, or tell it to close. */
  onFoundAtStart(host: PaneHost): void;
  /** Whether the pane's window is open now (the main window then draws no pane). */
  isOpen(): boolean;
  /** This page goes away (reload or close): tell the window to wait. */
  postGone(): void;
}

export interface PaneHost {
  /** Main window start: find a window that is already open and listen for the page going away. */
  start(): void;
  /** Starts following the window's lock (the window said hello, or it was found at start). */
  follow(): void;
  /** The window said hello: it holds its lock, so the pane lives there (also after that window reloaded). */
  hello(): void;
  /**
   * Opens the window, or brings it forward. Runs `window.open` synchronously: call it straight from the click, key or
   * menu handler, never after an await. False when the browser refused the window.
   */
  open(at?: WindowBounds): boolean;
  /** This side asks the window to close: the caller places the pane at once, the lock release then changes nothing. */
  markClosing(): void;
  /** Brings the window forward when this side holds its handle; false otherwise. */
  focus(): boolean;
  /** Test hook: forget the module state. */
  reset(): void;
}

let hostCheck: () => boolean = () => true;
const waitingHosts = new Set<() => void>();

/** Sets which tab hosts pane windows (the one holding the vault lock). Default: every tab. */
export function setPaneHostCheck(fn: () => boolean): void {
  hostCheck = fn;
}

/** The host check may have changed (this tab took the vault lock): started hosts look for their window now. */
export function paneHostingChanged(): void {
  [...waitingHosts].forEach((fn) => fn());
}

/** Pane windows need real windows (a desktop pointer) and Web Locks, like note windows, and the hosting tab. */
export const paneWindowAvailable = (): boolean => windowsAvailable() && hostCheck();

const lockHeld = async (locks: LockManager, name: string): Promise<boolean> =>
  ((await locks.query()).held ?? []).some((l) => l.name === name);

export function createPaneHost(spec: PaneHostSpec): PaneHost {
  let started = false;
  /** The lock was looked at once since this tab became the host. */
  let lookedUp = false;
  let following = false;
  let handle: Window | null = null;
  /**
   * This side asked the window to close (the pane moved back or was hidden). The pane is placed at once; the lock
   * release that follows then changes nothing, so a key pressed before that window is gone is never undone.
   */
  let closing = false;

  async function onReleased(locks: LockManager): Promise<void> {
    following = false;
    spec.onEnded();
    // A new window may have taken the lock meanwhile: follow that one.
    if (await lockHeld(locks, spec.lockName())) {
      follow();
      return;
    }
    handle = null;
    if (closing) {
      closing = false; // placed already when the close was asked for
      return;
    }
    spec.onClosedByWindow();
  }

  /** Once this tab hosts: a held lock means the window is open already (this tab reloaded or took over). */
  function lookUp(): void {
    if (!started || lookedUp || !hostCheck()) return;
    lookedUp = true;
    waitingHosts.delete(lookUp);
    const locks = locksApi();
    if (!locks) return;
    void lockHeld(locks, spec.lockName()).then((held) => {
      if (held) spec.onFoundAtStart(host);
      else spec.onAbsentAtStart();
    });
  }

  function follow(): void {
    const locks = locksApi();
    if (following || !locks || !hostCheck()) return;
    following = true;
    spec.onOpen();
    // A steal never rejects a waiting request, so the only rejection is this page going away.
    locks
      .request(spec.lockName(), { mode: "shared" }, () => undefined)
      .then(
        () => onReleased(locks),
        () => undefined,
      );
  }

  const host: PaneHost = {
    start() {
      if (started || typeof window === "undefined") return;
      started = true;
      window.addEventListener("pagehide", () => {
        if (spec.isOpen()) spec.postGone();
      });
      waitingHosts.add(lookUp);
      lookUp();
    },
    follow,
    hello() {
      if (!hostCheck()) return; // another tab of this vault hosts the window
      closing = false;
      if (following) spec.onOpen();
      else follow();
    },
    open(at) {
      if (handle && !handle.closed) {
        handle.focus();
        return true;
      }
      const base = new URL(import.meta.env.BASE_URL, window.location.origin).toString();
      const b = at ?? {
        x: window.screenX + Math.max(0, window.outerWidth - spec.size.w - 24),
        y: window.screenY + 48,
        ...spec.size,
      };
      const features = `popup=yes,left=${Math.round(b.x)},top=${Math.round(b.y)},width=${Math.round(b.w)},height=${Math.round(b.h)}`;
      const w = window.open(spec.url(base), spec.windowName(), features);
      if (!w) return false;
      handle = w;
      return true;
    },
    markClosing() {
      closing = true;
      handle = null;
    },
    focus() {
      if (!handle || handle.closed) return false;
      handle.focus();
      return true;
    },
    reset() {
      started = false;
      lookedUp = false;
      waitingHosts.delete(lookUp);
      following = false;
      handle = null;
      closing = false;
    },
  };
  return host;
}

/**
 * The window's side: holds `lockName` until the page goes away (the main window follows it to know the window is
 * open), and calls `onHeld` once it is ours. Without Web Locks it just calls `onHeld`.
 */
export function holdPaneLock(lockName: string, onHeld: () => void): void {
  const locks = locksApi();
  if (!locks) {
    onHeld();
    return;
  }
  void locks.request(
    lockName,
    () =>
      new Promise<void>(() => {
        onHeld();
      }),
  );
}

// ---- remembered bounds of pane windows ----

/** The smallest a pane window is made (also what a remembered size is raised to). */
export const PANE_MIN_SIZE = { w: 240, h: 240 } as const;

const boundsKey = (pane: string): string => `${names().paneWindowKeyPrefix}${pane}`;

export function savePaneBounds(pane: string, b: WindowBounds): void {
  try {
    localStorage.setItem(boundsKey(pane), serializeSavedWindow(b));
  } catch {
    // storage full or unavailable: the position is simply not remembered
  }
}

export function forgetPaneBounds(pane: string): void {
  try {
    localStorage.removeItem(boundsKey(pane));
  } catch {
    // nothing to forget
  }
}

/** The remembered bounds, kept on the screen area now (a monitor that is gone returns the window to the visible one). */
export function readPaneBounds(pane: string): WindowBounds | null {
  try {
    const b = parseSavedBounds(localStorage.getItem(boundsKey(pane)), PANE_MIN_SIZE);
    if (!b) return null;
    const s = window.screen as Screen & { availLeft?: number; availTop?: number };
    return fitToArea(b, {
      x: s.availLeft ?? 0,
      y: s.availTop ?? 0,
      w: s.availWidth,
      h: s.availHeight,
    });
  } catch {
    return null;
  }
}

/** The window's side: remembers this window's place whenever it can have changed. Returns the stop function. */
export function watchPaneBounds(pane: string): () => void {
  const save = (): void =>
    savePaneBounds(pane, {
      x: window.screenX,
      y: window.screenY,
      w: window.outerWidth,
      h: window.outerHeight,
    });
  save();
  const events: [EventTarget, string][] = [
    [window, "resize"],
    [window, "blur"],
    [window, "focus"],
    [window, "pagehide"],
    [document, "visibilitychange"],
    [document.documentElement, "pointerenter"],
    [document.documentElement, "pointerleave"],
  ];
  events.forEach(([el, ev]) => el.addEventListener(ev, save));
  return () => events.forEach(([el, ev]) => el.removeEventListener(ev, save));
}
