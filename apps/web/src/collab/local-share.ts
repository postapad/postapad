// Sharing one note between the windows of this device (option "Edit one note in several windows at once", off by
// default; docs/SYNC.md "Local windows"). Off: the edit lock decides which window edits a note and the others show it
// read-only (windows/edit-lock.ts). On, for the note this window shows:
// - the window that holds the note's edit lock is its host: once another window shows the note it runs the note's
//   hub (the file's only writer) and its editor is bound to the hub, as the host of a live share;
// - every other window showing the note is a guest: it joins the host over the note's local channel
//   (local-link.ts) and edits through it without the lock. When the host goes away its lock frees and the first
//   guest in the Web Locks queue takes it and becomes the host (no timer, no polling);
// - each window showing the note holds a shared Web Lock `…note-view-<ID>:<kind>:<window>`: a query of the held
//   locks lists the windows (a closed or crashed window's lock is gone), for the toolbar's "Also open in N windows".
//
// This module stays small and loads nothing of the CRDT stack; local-share-runtime.ts is loaded only once a second
// window shows the note.
import { getSettings, subscribeSettings } from "../settings/store";
import { getBindingStatus, isLiveNote, subscribeBinding, subscribeLive } from "../editor/binding";
import { saveNow } from "../editor/save-now";
import { editLocks } from "../windows/edit-lock-page";
import type { LockState } from "../windows/edit-lock";
import { NOTE_LOCK_PREFIX, isNoteWindowSearch } from "../windows/route";
import { WRITER_ID } from "../storage/writer-liveness";
import { closeNote } from "../notes/store";
import { openView } from "../views/store";
import { getPlatform } from "../platform";
import {
  LocalLink,
  helloAnswer,
  holderAfterLive,
  windowsOfLocks,
  type LocalMessage,
  type LocalWindowKind,
  type PortLike,
  type SharedWindow,
} from "./local-link";
import type { LocalGuestHandle, LocalHostHandle } from "./local-share-runtime";

export type { SharedWindow } from "./local-link";

export const localChannelName = (noteId: string): string =>
  `${NOTE_LOCK_PREFIX}live-${noteId.toUpperCase()}`;
const viewPrefix = (noteId: string): string => `${NOTE_LOCK_PREFIX}view-${noteId.toUpperCase()}:`;
export const viewLockName = (noteId: string, kind: LocalWindowKind, window: string): string =>
  `${viewPrefix(noteId)}${kind}:${window}`;

const runtime = () => import("./local-share-runtime");

interface Current {
  readonly noteId: string;
  readonly link: LocalLink;
  /** Gives the view lock back. */
  readonly dropView: () => void;
  /** Our own claim while hosting: the note's lock stays here until the hub has written everything. */
  hostClaim: (() => void) | null;
  host: Promise<LocalHostHandle> | null;
  guest: Promise<LocalGuestHandle> | null;
  /** The window whose hub the guest joined. */
  hostWindow: string | null;
  epoch: number;
  /** The guest joined a host at least once (only such a guest takes over hosting when it gets the lock). */
  joined: boolean;
  /**
   * The holder answered "solo" (it edits the note without sharing it): no guest waits for it until this window's lock
   * state changes or a window announces itself as holder or host.
   */
  solo: boolean;
  /** This window answered "solo" because a live share ran here: it says "holder" once that share ends. */
  saidSolo: boolean;
  /** The lock state onLock last saw. */
  lockSeen: LockState | null;
  ended: boolean;
  /** Messages handled one after another (each may wait for the runtime). */
  queue: Promise<void>;
}

const kind: LocalWindowKind =
  typeof location !== "undefined" && isNoteWindowSearch(location.search) ? "note" : "main";
const self = WRITER_ID;
let current: Current | null = null;
let others: SharedWindow[] = [];
const listeners = new Set<() => void>();
let installed = false;

const notify = (): void => {
  for (const fn of [...listeners]) fn();
};

export function subscribeSharedWindows(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
/** The other windows of this device that show the note this window shows (empty while the option is off). */
export const sharedWindows = (): readonly SharedWindow[] => others;
export const isSharingOn = (): boolean => getSettings().windowsShareNotes;

const locks = (): LockManager | undefined =>
  typeof navigator === "undefined" ? undefined : (navigator as { locks?: LockManager }).locks;

function shownNote(): string | null {
  const st = getBindingStatus();
  if (st.id === null || st.readOnly === "none-selected") return null;
  return st.id.toUpperCase();
}

/** Counts the windows showing the note again (lock snapshot: never stale for a window that is gone). */
async function recount(): Promise<void> {
  const c = current;
  const lm = locks();
  if (!c || !lm) {
    if (others.length > 0) {
      others = [];
      notify();
    }
    return;
  }
  const snap = await lm.query().catch(() => null);
  if (current !== c) return;
  // Only the windows' own shared view locks count (the exclusive requests below only wait for them to go).
  const names = [...(snap?.held ?? []), ...(snap?.pending ?? [])]
    .filter((l) => l.mode === "shared")
    .map((l) => l.name);
  const next = windowsOfLocks(names, viewPrefix(c.noteId), self);
  for (const w of next) watchGone(c, lm, viewLockName(c.noteId, w.kind, w.id));
  if (next.length !== others.length || next.some((w, i) => others[i]?.id !== w.id)) {
    others = next;
    notify();
  }
}

/**
 * Waits for a listed window's view lock to be let go (it left the note, closed or crashed), then counts again: an
 * exclusive request is granted only once the window's shared hold has ended, so the list never depends on when a
 * message arrives. The request is given back at once; it ends with this window's own view of the note.
 */
const watches = new Map<string, AbortController>();
function watchGone(c: Current, lm: LockManager, name: string): void {
  if (watches.has(name)) return;
  const ac = new AbortController();
  watches.set(name, ac);
  lm.request(name, { signal: ac.signal }, () => undefined)
    .then(() => {
      if (watches.get(name) === ac) watches.delete(name);
      if (current === c) void recount();
    })
    .catch(() => {
      if (watches.get(name) === ac) watches.delete(name);
    });
}
function stopWatches(): void {
  for (const ac of watches.values()) ac.abort();
  watches.clear();
}

function holdViewLock(noteId: string): () => void {
  const lm = locks();
  if (!lm) return () => undefined;
  let release: () => void = () => undefined;
  let dropped = false;
  void lm
    .request(viewLockName(noteId, kind, self), { mode: "shared" }, () => {
      if (dropped) return undefined;
      return new Promise<void>((r) => {
        release = r;
        current?.link.post({ t: "views" });
        void recount();
      });
    })
    .catch(() => undefined);
  return () => {
    dropped = true;
    release();
  };
}

function openPort(noteId: string): PortLike {
  if (typeof BroadcastChannel === "undefined") {
    return { postMessage: () => undefined, onmessage: null, close: () => undefined };
  }
  return new BroadcastChannel(localChannelName(noteId)) as unknown as PortLike;
}

function enqueue(c: Current, fn: () => Promise<void>): void {
  c.queue = c.queue.then(fn).catch((e: unknown) => {
    console.warn("shared windows:", e);
  });
}

/** Runs the hub here (this window holds the note's lock and another window shows the note). */
function ensureHost(c: Current): Promise<LocalHostHandle> {
  if (c.host) return c.host;
  // Our own claim keeps the lock here until stop() has written everything, even if the editor moves on.
  const claim = editLocks().claim(c.noteId);
  c.hostClaim = () => claim.release();
  const epoch = ++c.epoch;
  c.host = (async () => {
    const rt = await runtime();
    const g = c.guest;
    c.guest = null;
    const h = g ? await (await g).promote(epoch) : await rt.startHost(c.noteId, epoch);
    c.link.post({ t: "host", epoch });
    return h;
  })();
  c.host.catch(() => {
    c.host = null;
    c.hostClaim?.();
    c.hostClaim = null;
  });
  return c.host;
}

function ensureGuest(c: Current): Promise<LocalGuestHandle> {
  c.guest ??= runtime().then((rt) => rt.startGuest(c.noteId, () => askFlush(c)));
  return c.guest;
}

const holds = (noteId: string): boolean => editLocks().state(noteId) === "held";
const holderState = (c: Current) => ({
  holds: holds(c.noteId),
  hosting: c.host !== null,
  guest: c.guest !== null,
  live: isLiveNote(c.noteId),
});

/**
 * A note stopped (or started) being live here. When this window told the others "solo" for the note because a live
 * share ran here and that share ended, it says "holder": the windows that stopped waiting join it now instead of
 * staying read-only until their own lock changes.
 */
function onLiveChange(): void {
  const c = current;
  if (!c || c.ended || !c.saidSolo || isLiveNote(c.noteId)) return;
  // After the messages already queued (a "hello" being answered may still start a hub here).
  enqueue(c, () => {
    if (current === c && !c.ended && holderAfterLive({ ...holderState(c), saidSolo: c.saidSolo })) {
      c.saidSolo = false;
      c.link.post({ t: "holder" });
    }
    return Promise.resolve();
  });
}

function onMessage(c: Current, m: LocalMessage): void {
  if (current !== c || c.ended) return;
  switch (m.t) {
    case "views":
      void recount();
      return;
    case "show":
      window.focus();
      void getPlatform()
        .desktop?.window.focus()
        .catch(() => undefined);
      return;
    case "close":
      void closeThisWindow();
      return;
    default:
  }
  enqueue(c, async () => {
    if (current !== c || c.ended) return;
    switch (m.t) {
      case "hello": {
        const answer = helloAnswer(holderState(c));
        if (answer === null) return;
        // The note is shared live with other devices from this window: its hub is the only one; local windows stay
        // read-only (take over as with the option off) until that share ends (onLiveChange).
        if (answer === "solo") {
          c.saidSolo = true;
          c.link.post({ t: "solo" });
          return;
        }
        const h = await ensureHost(c);
        h.addGuest(m.from, c.link.linkTo(m.from));
        c.link.post({ t: "host", epoch: h.epoch });
        return;
      }
      case "solo": {
        // The holder edits the note without sharing it: a guest that never joined stops waiting, so the note shows
        // as with the option off (read-only, following what is stored, Take over). Never a joined guest or a host.
        if (c.host || c.joined || !c.guest) return;
        c.solo = true;
        const g = await c.guest.catch(() => null);
        c.guest = null;
        await g?.close();
        return;
      }
      case "holder":
      case "host": {
        if (c.host) return; // a stale host message: this window hosts now
        c.solo = false;
        const g = await ensureGuest(c);
        if (m.t === "holder") {
          c.link.post({ t: "hello" });
          return;
        }
        if (c.hostWindow === m.from && m.epoch === c.epoch) return; // joined already
        c.joined = true;
        if (c.hostWindow !== m.from) failFlushes();
        c.hostWindow = m.from;
        c.epoch = m.epoch;
        g.join(c.link.linkTo(m.from));
        return;
      }
      case "frame": {
        if (c.host && m.from !== c.hostWindow) {
          (await c.host).receive(m.from, m.channel, m.bytes);
          return;
        }
        if (c.guest && m.from === c.hostWindow) (await c.guest).handle(m.channel, m.bytes);
        return;
      }
      case "flush": {
        const h = c.host ? await c.host : null;
        const ok = h ? await h.settle() : false;
        c.link.post({ t: "flushed", to: m.from, id: m.id, ok });
        return;
      }
      case "bye": {
        c.link.forget(m.from);
        void recount();
        if (c.host) {
          const h = await c.host;
          h.removeGuest(m.from);
          if (h.guests() === 0) await stopHosting(c);
        } else if (c.guest && m.from === c.hostWindow) {
          c.hostWindow = null;
          failFlushes();
          (await c.guest).leave(); // the next holder of the lock (maybe this window) hosts
        }
        return;
      }
      default:
    }
  });
}

/** The last guest left: the hub stops after its writes and this window saves on its own again. */
async function stopHosting(c: Current): Promise<void> {
  const h = c.host;
  if (!h) return;
  c.host = null;
  try {
    await (await h).stop();
  } finally {
    c.hostClaim?.();
    c.hostClaim = null;
  }
}

let flushSeq = 0;
const flushWaits = new Map<number, (ok: boolean) => void>();
/** The host went away (or a new one took over): questions it will never answer are answered "not stored". */
function failFlushes(): void {
  for (const done of flushWaits.values()) done(false);
  flushWaits.clear();
}

/** A guest asks its host to confirm that everything it sent is stored (in the order it was sent). */
function askFlush(c: Current): Promise<boolean> {
  const to = c.hostWindow;
  if (!to) return Promise.resolve(false);
  const id = ++flushSeq;
  return new Promise<boolean>((resolve) => {
    flushWaits.set(id, resolve);
    c.link.post({ t: "flush", to, id });
  });
}

function start(noteId: string): void {
  const c: Current = {
    noteId,
    link: null as unknown as LocalLink,
    dropView: () => undefined,
    hostClaim: null,
    host: null,
    guest: null,
    hostWindow: null,
    epoch: 0,
    joined: false,
    solo: false,
    saidSolo: false,
    lockSeen: null,
    ended: false,
    queue: Promise.resolve(),
  };
  const link = new LocalLink(openPort(noteId), self, {
    message: (m) => {
      if (m.t === "flushed") {
        flushWaits.get(m.id)?.(m.ok);
        flushWaits.delete(m.id);
        return;
      }
      onMessage(c, m);
    },
    gap: (from) => {
      // Frames were missed: a guest joins its host again; a host drops the guest, which then joins again.
      enqueue(c, async () => {
        if (c.host) {
          (await c.host).removeGuest(from);
          c.link.post({ t: "host", epoch: c.epoch });
        } else if (c.guest && from === c.hostWindow) {
          (await c.guest).join(c.link.linkTo(from));
        }
      });
    },
  });
  (c as { link: LocalLink }).link = link;
  current = c;
  (c as { dropView: () => void }).dropView = holdViewLock(noteId);
  onLock();
}

/** Leaves the note: a guest hands over what it typed first, a host writes everything and lets the lock go. */
async function stop(c: Current, urgent = false): Promise<void> {
  if (c.ended) return;
  c.ended = true;
  if (current === c) current = null;
  stopWatches();
  others = [];
  notify();
  c.dropView();
  if (!urgent && c.guest) {
    // A guest leaves before saying bye: what it typed is confirmed stored by the host first (else it stays mirrored).
    await c.queue;
    const g = await c.guest.catch(() => null);
    c.guest = null;
    await g?.close();
  }
  c.link.post({ t: "bye" });
  c.link.post({ t: "views" });
  if (urgent) {
    failFlushes();
    c.link.close();
    return;
  }
  await c.queue;
  await stopHosting(c).catch(() => undefined);
  failFlushes();
  c.link.close();
}

/** The lock of the shown note changed: a holder announces itself; a guest that got the lock becomes the host. */
function onLock(): void {
  const c = current;
  if (!c || c.ended) return;
  const state = editLocks().state(c.noteId);
  if (state !== c.lockSeen) {
    c.lockSeen = state;
    c.solo = false; // the note was taken or handed on: whoever holds it now is asked again
    c.saidSolo = false; // and the other windows see the change themselves
  }
  if (state === "held" && !c.host) {
    if (c.guest && !c.joined) {
      // Never joined a host (the holder did not share, e.g. a live share ran there) and took the note over: it edits
      // on its own, as with the option off.
      enqueue(c, async () => {
        const g = await c.guest?.catch(() => null);
        c.guest = null;
        await g?.close();
        c.link.post({ t: "holder" });
      });
    } else if (c.guest) {
      // A guest got the lock (its host went away): it hosts now, and stops at once when nobody else is left.
      enqueue(c, async () => {
        await ensureHost(c);
        await recount();
        if (others.length === 0 && current === c) await stopHosting(c);
      });
    } else c.link.post({ t: "holder" });
  } else if ((state === "elsewhere" || state === "moved") && !c.host && !c.guest && !c.solo) {
    enqueue(c, async () => {
      await ensureGuest(c);
      c.link.post({ t: "hello" });
    });
  }
}

/** The note this window was asked to leave ("Close" from another window): not joined again while still shown. */
let leaving: string | null = null;

function sync(): void {
  const shown = shownNote();
  if (leaving !== null && shown !== leaving) leaving = null;
  const want = isSharingOn() && shown !== leaving ? shown : null;
  if (current?.noteId !== want) {
    const old = current;
    if (old) void stop(old);
    if (want) start(want);
    else void recount();
  }
  syncSolo();
}

/**
 * Notes this window holds the edit lock of without sharing them: an inline box (or another editor that is not the
 * main one) edits them here. Their channel answers every "hello" with "solo", and says it once when it opens, so a
 * window that waits to share the note shows it as with the option off instead of waiting for a host that never
 * comes (its editor would not follow what is stored meanwhile).
 */
const soloLinks = new Map<string, LocalLink>();
function syncSolo(): void {
  const want = new Set(isSharingOn() ? editLocks().heldNotes() : []);
  if (current) want.delete(current.noteId);
  for (const [id, link] of soloLinks) {
    if (want.has(id)) continue;
    link.close();
    soloLinks.delete(id);
  }
  for (const id of want) {
    if (soloLinks.has(id)) continue;
    const link: LocalLink = new LocalLink(openPort(id), self, {
      message: (m) => {
        if (m.t === "hello") link.post({ t: "solo" });
      },
      gap: () => undefined,
    });
    soloLinks.set(id, link);
    link.post({ t: "solo" });
  }
}

/** "Close" from another window: a note window stores everything and closes; the main window leaves the note. */
async function closeThisWindow(): Promise<void> {
  const c = current;
  leaving = c?.noteId ?? null; // the binding still shows the note for a moment: it must not join again meanwhile
  if (c) await stop(c);
  await saveNow().catch(() => undefined);
  if (kind === "note") {
    setTimeout(() => {
      window.close();
    }, 0);
    return;
  }
  closeNote();
  openView("dashboard", { expanded: true });
}

/** This window hosts the note for other windows or is a guest of another window's (no live share may start). */
export function isSharedBetweenWindows(noteId: string | null): boolean {
  const c = current;
  return (
    noteId !== null && c?.noteId === noteId.toUpperCase() && (c.host !== null || c.guest !== null)
  );
}

/** Asks window `id` to come to the front. */
export function showWindow(id: string): void {
  current?.link.post({ t: "show", to: id });
}
/** Asks window `id` to close (a main window leaves the note instead). */
export function closeWindow(id: string): void {
  current?.link.post({ t: "close", to: id });
}

/** Starts following the shown note and the option (idempotent). */
export function installLocalShare(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  editLocks().setEager((id) => isSharingOn() && current?.noteId === id.toUpperCase());
  subscribeBinding(sync);
  subscribeSettings(sync);
  editLocks().subscribe(onLock);
  editLocks().subscribe(syncSolo);
  subscribeLive(onLiveChange);
  window.addEventListener("focus", () => void recount());
  window.addEventListener("pagehide", () => {
    const c = current;
    if (c) void stop(c, true);
  });
  sync();
}
