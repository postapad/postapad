// Every page (main window, note window) is one writer with its own id. While the page lives it holds the Web Lock
// `postapad:writer-<id>` (profile-scoped by its name). The localStorage mirrors of unsaved work carry that id in
// their keys, so:
//   - each page writes and removes only its own entries (two windows editing never touch each other's), and
//   - recovery handles only the entries of pages that are gone: the lock of a gone page is free, and the tab that
//     recovers takes it while it does, so no two tabs recover the same entries (no duplicate copies).
// The lock is requested when this module is loaded, before the page can write any mirror entry, so a tab that later
// finds the entry asks for the lock after it and cannot get it while the page lives (the lock manager grants in order).
import { optionalGlobal } from "../optional-env";
import { names } from "../profiles/active";

function newId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
}

/** This page's writer id (unique per page load). Also its id on the windows channel. */
export const WRITER_ID = newId();

/** A writer id as it may appear inside a mirror key. */
export const WRITER_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

export const writerLockName = (writer: string): string => names().writerLockPrefix + writer;

const lockManager = (): LockManager | undefined =>
  (optionalGlobal.navigator as { locks?: LockManager } | undefined)?.locks;

let held = false;
/** Holds this page's writer lock until the page goes away (idempotent). */
export function holdWriterLock(): void {
  const locks = lockManager();
  if (held || !locks) return;
  held = true;
  void locks
    .request(writerLockName(WRITER_ID), () => new Promise<void>(() => undefined))
    .catch(() => undefined);
}
holdWriterLock();

/**
 * Runs `run` while holding the lock of `writer`, if that page is gone (its lock is free). False when the page still
 * lives, or another tab is recovering its entries right now. Without Web Locks nothing can tell: every other writer
 * counts as gone (the app then behaves as the only tab, as everywhere else).
 */
export async function claimGoneWriter(writer: string, run: () => Promise<void>): Promise<boolean> {
  if (writer === WRITER_ID) return false;
  const locks = lockManager();
  if (!locks) {
    await run();
    return true;
  }
  return locks.request(writerLockName(writer), { ifAvailable: true }, async (lock) => {
    if (!lock) return false;
    await run();
    return true;
  });
}

/**
 * Waits in the background until the page `writer` is gone, then runs `run` while holding its lock (so no other tab
 * handles its entries meanwhile). Aborting `signal` ends the wait.
 */
export function whenWriterGone(
  writer: string,
  run: () => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const locks = lockManager();
  if (!locks || writer === WRITER_ID) return Promise.resolve();
  return locks
    .request(writerLockName(writer), signal ? { signal } : {}, () => run())
    .then(() => undefined)
    .catch(() => undefined);
}

/**
 * True when the Web Lock `name` is held, and only by this page (the lock manager names the client of every held
 * lock; this page's client is the one that holds its writer lock). False when it is free, held by another page, or
 * the browser cannot tell.
 */
export async function heldOnlyHere(name: string): Promise<boolean> {
  const locks = lockManager();
  if (!locks?.query) return false;
  const q = await locks.query();
  const held = q.held ?? [];
  const own = held.find((h) => h.name === writerLockName(WRITER_ID))?.clientId;
  if (own === undefined) return false;
  const holders = held.filter((h) => h.name === name);
  return holders.length > 0 && holders.every((h) => h.clientId === own);
}
