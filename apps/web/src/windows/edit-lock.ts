// Who edits a note: one Web Lock per note (`postapad:note-<id>`, scoped to the profile by its name). A window edits a
// note only while it holds that lock; every other window shows the note read-only, and every other note stays
// editable. The main window, note windows and sticker editors all go through this module.
//
// Take over (the editing right of a note moves to the asking window):
//   1. The requester sends "release" on the windows channel and the TakeoverPolicy decides how to go on.
//   2. The holder answers "busy" at once when it has anything to finish (a write, unsaved text, an IME composition),
//      lets an open composition end, makes its editor read-only and writes what it still holds. Only when that
//      write is stored does it answer "released"; a write that failed (storage error, conflict, note gone) is
//      answered with "failed" and the holder keeps the note.
//   3. After "released" the holder still holds the lock (read-only) until the requester takes it with a steal. If the
//      requester gives up ("release-cancel") or its page goes away (its writer lock frees), the holder edits again:
//      the note is never left without an editor.
//   If the holder stays silent (frozen, throttled in the background) the local policy steals the lock; the old
//   holder's request then rejects with AbortError, it turns read-only and its unsaved text stays in its own entry of
//   the pending mirror, so a later write is judged by the rev checks of storage and can never replace the newer text.
//   If the holder is busy and does not finish in time, or cannot write, nothing is forced: the result names the
//   reason and the holder is asked to come to the front.
//
// A window that changes a note on its own (recovery of unsaved text, restoring a revision, trashing) marks that work
// ("busyWhile"): a take over that arrives meanwhile is answered "busy" and waits until the work is done, so the lock
// is never stolen from under a write in flight. Trashing a note another window edits first asks that window for the
// note the same way a take over does ("acquire").
//
// When the holder lets a note go, the lock is taken by a window in the front: a window that waits for the note claims
// it when the lock frees only if it has the focus, else the next time it comes to the front.
import type { IdleStatus, ReleaseStatus, WindowsMessage } from "./route";

export type LockState =
  /** Not claimed by this window. */
  | "none"
  /** Trying to get the lock (first attempt in flight). */
  | "trying"
  /** This window holds the lock and may edit. */
  | "held"
  /** Another window holds it. */
  | "elsewhere"
  /** This window had it and gave it up (handoff) or lost it (stolen): read-only until it takes the note back. */
  | "moved";

export type TakeoverFailure = "busy" | "failed" | "declined" | "race" | "unavailable";
export type TakeoverResult = { ok: true } | { ok: false; reason: TakeoverFailure };

/** What the requester's policy can do while negotiating with the holder. */
export interface TakeoverIo {
  /** Sends the release request to the other windows. */
  send(): void;
  /** The holder's next answer, or null after `ms` without one. */
  nextReply(ms: number): Promise<ReleaseStatus | null>;
}
export type TakeoverOutcome =
  /** The lock may be taken; `steal` when the holder never answered (it is taken from it). */
  { go: true; steal: boolean } | { go: false; reason: TakeoverFailure };

/**
 * How a take over is negotiated with the holder.
 *   local (this device): forced. The holder gets a very short window to answer; whether or not it answers, the lock
 *     is taken. Only a holder that says it is busy saving is waited for, up to a bound.
 *   remote (another person's device in a live session, `remotePolicy` below): the holder is asked to accept or
 *     decline and editing moves only after it accepts; a decline leaves the requester read-only with a short notice
 *     (`{ go: false, reason: "declined" }`). Nothing is taken by force and no timer grants it.
 */
export interface TakeoverPolicy {
  negotiate(io: TakeoverIo): Promise<TakeoverOutcome>;
}

/**
 * The timings of a local take over, all in one place. They decide only how long the requester waits, never the order
 * of writes (that is the lock and the rev checks): a holder that does not answer at all within the silent window is
 * overruled, one that answers "busy" is waited for up to the busy bound and then left alone.
 */
export const HANDOVER_TIMING = {
  /** A holder that does not answer within this is taken from (frozen or throttled page). */
  silentMs: 300,
  /** How long a holder that answered "busy" may take to finish its write. */
  busyMs: 1500,
  /**
   * How long recovery waits for the editing window to say it has typed nothing (askIdle). This timer only picks the
   * safe side: without an answer the leftover text becomes a separate copy, it is never written over anything. On a
   * slow machine the result can be a copy where a fast one restores in place; no text is lost either way.
   */
  idleAskMs: 300,
} as const;
export const LOCAL_SILENT_MS = HANDOVER_TIMING.silentMs;
export const LOCAL_BUSY_MS = HANDOVER_TIMING.busyMs;

export function localPolicy(
  silentMs: number = LOCAL_SILENT_MS,
  busyMs: number = LOCAL_BUSY_MS,
): TakeoverPolicy {
  return {
    async negotiate(io) {
      io.send();
      let r = await io.nextReply(silentMs);
      if (r === null) return { go: true, steal: true };
      if (r === "busy") {
        r = await io.nextReply(busyMs);
        if (r === null) return { go: false, reason: "busy" };
      }
      if (r === "released") return { go: true, steal: false };
      return { go: false, reason: "failed" };
    },
  };
}

/** What the holder (another person's device) answered to a remote take over request. */
export type RemoteAnswer = "granted" | "declined" | "unavailable";

/**
 * The remote take over: another person's device holds the note in a live session. `ask` sends the request on the
 * session's policy channel and settles with the holder's answer; it stays pending until the holder answers, `signal`
 * aborts (the requester cancelled; `ask` withdraws the request on the channel) or the session ends ("unavailable").
 * Never steals and never times out: a silent holder is waited for.
 */
export function remotePolicy(
  ask: (signal: AbortSignal) => Promise<RemoteAnswer>,
  signal: AbortSignal = new AbortController().signal,
): TakeoverPolicy {
  return {
    async negotiate() {
      if (signal.aborted) return { go: false, reason: "unavailable" };
      const answer = await ask(signal);
      if (answer === "granted") return { go: true, steal: false };
      return { go: false, reason: answer === "declined" ? "declined" : "unavailable" };
    },
  };
}

/** How a window hands a note over (one per editor that shows the note). */
export interface YieldJob {
  /** Something must still be finished (a write running, unsaved text, an IME composition): the requester waits. */
  busy: boolean;
  /** Settles once the text is final (an IME composition is committed, never cut off). Nothing is written yet. */
  settle(): Promise<void>;
  /** Writes what is held (the editor is read-only by then); rejects when it could not be stored. */
  write(): Promise<void>;
}
/** What a window registers so it can hand a note over; null when it does not show that note. */
export type YieldHook = (noteId: string) => YieldJob | null;

export interface EditLockDeps {
  locks: LockManager | undefined;
  lockName(noteId: string): string;
  /** Unique per page load. */
  ownId: string;
  /** The Web Lock a page with id `ownId` holds while it lives (see storage/writer-liveness.ts). */
  writerLockName?(ownId: string): string;
  send(msg: WindowsMessage): void;
  listen(fn: (m: WindowsMessage) => void): () => void;
  policy: TakeoverPolicy;
  /** Brings this window to the front (focus request from another window). */
  focusSelf(): void;
  /** This window is in the front (default: always). */
  hasFocus?(): boolean;
  /** Calls `fn` whenever this window comes to the front. Returns the unsubscribe function. */
  onFront?(fn: () => void): () => void;
  /** Calls `fn` when the page is shown again from the back/forward cache. Returns the unsubscribe function. */
  onRestore?(fn: () => void): () => void;
}

/** This window answered a release request and is handing the note to `to`. */
interface Yielding {
  to: string;
  /** "released" was sent: a steal by `to` is the agreed handover, not a loss. */
  replied: boolean;
  /** The requester gave up (or its page went away) while this window was still writing. */
  cancelled: boolean;
  /** Ends the wait for the requester's page to go away. */
  stop: AbortController;
}

interface Entry {
  id: string;
  refs: number;
  state: LockState;
  /** Every claim of it was released: a grant that arrives now is given back at once. */
  dead: boolean;
  /** Resolves the promise the lock callback returned: gives the lock up. */
  drop: (() => void) | null;
  watch: AbortController | null;
  /** The lock freed while this window was in the background: it claims the note when it comes to the front. */
  idle: boolean;
  yielding: Yielding | null;
  taking: Promise<TakeoverResult> | null;
  ready: Promise<LockState>;
}

export interface Claim {
  /** Settles when the first attempt to get the lock is done. */
  ready: Promise<LockState>;
  state(): LockState;
  /** Idempotent. */
  release(): void;
}

const isAbort = (e: unknown): boolean => (e as { name?: string } | null)?.name === "AbortError";
const NOT_FREE = Symbol("not free");

export class EditLocks {
  private readonly entries = new Map<string, Entry>();
  private remote: ((noteId: string) => TakeoverPolicy | null) | null = null;
  /** Notes this window waits for as a guest of a shared note (collab/local-share.ts): taken when free, in the back too. */
  private eager: ((noteId: string) => boolean) | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly lostListeners = new Set<(id: string) => void>();
  private readonly hooks = new Set<YieldHook>();
  /** Tests: act as a window that does not answer (frozen or throttled in the background). */
  private deaf = false;
  setDeaf(on: boolean): void {
    this.deaf = on;
  }
  private readonly replies = new Map<string, Set<(s: ReleaseStatus) => void>>();
  private readonly idleReplies = new Map<string, Set<(s: IdleStatus) => void>>();
  /** Work this window does on a note (see busyWhile): count and a promise that settles when the last piece ends. */
  private readonly work = new Map<string, { n: number; done: Promise<void>; end: () => void }>();
  /** Requesters that waited behind the work of this window, by `<note>|<requester>`: set when one gives up. */
  private readonly waiting = new Map<string, { cancelled: boolean }>();

  constructor(private readonly deps: EditLockDeps) {
    deps.listen((m) => this.onMessage(m));
    deps.onFront?.(() => this.onFront());
    deps.onRestore?.(() => this.onRestore());
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }
  /** Called when this window lost a note's lock without handing it over (it was stolen). */
  onLost(fn: (id: string) => void): () => void {
    this.lostListeners.add(fn);
    return () => void this.lostListeners.delete(fn);
  }
  addYieldHook(fn: YieldHook): () => void {
    this.hooks.add(fn);
    return () => void this.hooks.delete(fn);
  }

  state(noteId: string): LockState {
    return this.entries.get(noteId.toUpperCase())?.state ?? "none";
  }
  /** This window holds the note's lock. */
  holds = (noteId: string): boolean => this.state(noteId) === "held";
  /** The notes whose lock this window holds now (upper-case ids). */
  heldNotes(): string[] {
    return [...this.entries.values()].filter((e) => e.state === "held").map((e) => e.id);
  }
  /** This window holds the note and none of its editors has unsaved text, a write or a composition for it. */
  holdsUnchanged(noteId: string): boolean {
    const id = noteId.toUpperCase();
    return this.holds(id) && ![...this.hooks].some((h) => h(id)?.busy === true);
  }

  private setState(e: Entry, s: LockState): void {
    if (e.state === s) return;
    e.state = s;
    this.listeners.forEach((fn) => fn());
  }

  /** Notes whose lock this window holds for a moment only (whileEditable, recovery): see `answersFor`. */
  private readonly tempHeld = new Map<string, number>();
  /** Marks `id` as held by this window for the duration of `fn` (a lock taken for one write). */
  async whileHeldFor<T>(noteId: string, fn: () => Promise<T>): Promise<T> {
    const id = noteId.toUpperCase();
    this.tempHeld.set(id, (this.tempHeld.get(id) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const n = (this.tempHeld.get(id) ?? 1) - 1;
      if (n > 0) this.tempHeld.set(id, n);
      else this.tempHeld.delete(id);
    }
  }
  /** Only the window that holds a note's lock answers take overs for it (never one that merely writes into it). */
  private holdsLock(id: string): boolean {
    return this.holds(id) || this.tempHeld.has(id);
  }

  /** Read through a call: the field changes across awaits. */
  private watching(e: Entry): boolean {
    return e.watch !== null;
  }

  private live(e: Entry): boolean {
    return !e.dead && this.entries.get(e.id) === e;
  }

  claim(noteId: string): Claim {
    const id = noteId.toUpperCase();
    let e = this.entries.get(id);
    if (!e) {
      e = this.create(id);
      this.entries.set(id, e);
    }
    e.refs++;
    const entry = e;
    let done = false;
    return {
      ready: entry.ready,
      state: () => entry.state,
      release: () => {
        if (done) return;
        done = true;
        if (--entry.refs > 0) return;
        // Dead first: a request still queued for it gives the lock back as soon as it is granted.
        entry.dead = true;
        entry.watch?.abort();
        entry.watch = null;
        entry.yielding?.stop.abort();
        entry.drop?.();
        if (this.entries.get(id) === entry) this.entries.delete(id);
        entry.state = "none";
        this.listeners.forEach((fn) => fn());
      },
    };
  }

  private create(id: string): Entry {
    const e: Entry = {
      id,
      refs: 0,
      state: "trying",
      dead: false,
      drop: null,
      watch: null,
      idle: false,
      yielding: null,
      taking: null,
      ready: Promise.resolve("trying"),
    };
    if (!this.deps.locks) {
      e.state = "held"; // no Web Locks: cannot tell, behave as the only window
      e.ready = Promise.resolve("held");
      return e;
    }
    e.ready = this.tryFree(e).then((got) => {
      if (!got && this.live(e)) this.watchFree(e);
      return e.state;
    });
    return e;
  }

  /** One attempt to take a free lock. True when it is now held. */
  private tryFree(e: Entry): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      this.requestHold(e, { ifAvailable: true }, resolve);
    });
  }

  /** Requests the lock and keeps it until `e.drop()`; reports the first outcome through `first`. */
  private requestHold(
    e: Entry,
    opts: { ifAvailable?: true; steal?: true },
    first: (got: boolean) => void,
  ): void {
    const locks = this.deps.locks!;
    let mine = false;
    void locks
      .request(this.deps.lockName(e.id), opts, (lock) => {
        if (!lock) {
          first(false);
          return undefined;
        }
        // Granted after every claim was released (fast note switching, a closed window): give it back at once.
        if (!this.live(e)) {
          first(false);
          return undefined;
        }
        mine = true;
        return new Promise<void>((release) => {
          e.drop = () => {
            e.drop = null;
            release();
          };
          this.setState(e, "held");
          first(true);
        });
      })
      .catch((err: unknown) => {
        if (mine && isAbort(err) && this.live(e) && e.drop) this.onStolen(e);
        else if (!mine) first(false);
      });
  }

  /** The lock was taken from this window (a steal). */
  private onStolen(e: Entry): void {
    e.drop = null;
    const y = e.yielding;
    e.yielding = null;
    y?.stop.abort();
    this.setState(e, "moved");
    // After "released" this is the agreed handover; otherwise the note was taken without one: unsaved text stays
    // with this page (its own mirror entry), and the editors are told.
    if (!y?.replied) this.lostListeners.forEach((fn) => fn(e.id));
    this.watchFree(e); // waits behind the window that took the lock; read-only until then
  }

  /** Waits (in the background) for the lock to be free, then takes it if this window is in the front. */
  private watchFree(e: Entry): void {
    if (!this.live(e)) return;
    if (e.state !== "moved") this.setState(e, "elsewhere");
    const locks = this.deps.locks;
    if (!locks) return;
    e.watch?.abort();
    e.idle = false;
    const ac = new AbortController();
    e.watch = ac;
    locks
      .request(this.deps.lockName(e.id), { mode: "shared", signal: ac.signal }, () => undefined)
      .then(async () => {
        if (ac.signal.aborted || !this.live(e) || e.state === "held") return;
        e.watch = null;
        // Only a window in the front takes the note: several windows waiting for it never race for it. A guest of a
        // shared note takes it in the back too: the windows still showing it need a host, and the Web Lock lets only
        // one of them have it (the others keep waiting behind it).
        if (this.deps.hasFocus && !this.deps.hasFocus() && !this.eager?.(e.id)) {
          e.idle = true;
          return;
        }
        if (!(await this.tryFree(e)) && this.live(e) && !this.watching(e)) this.watchFree(e);
      })
      .catch(() => {
        // Our own abort ends the wait. A steal never rejects a waiting request (only a held one), so any other
        // rejection means this page is going away: asking again would loop without end and block the unload.
        // The dead request must not look like a live watch, or nothing could ever arm a new one.
        if (e.watch === ac) e.watch = null;
      });
  }

  /**
   * The page came back from the back/forward cache: a watch request of before is gone or stale (and a steal at the
   * very moment it was granted may have been missed), so every note we wait for is watched again from scratch.
   */
  private onRestore(): void {
    for (const e of this.entries.values()) {
      if (!this.live(e) || (e.state !== "elsewhere" && e.state !== "moved")) continue;
      e.watch?.abort();
      e.watch = null;
      this.watchFree(e);
    }
  }

  /** This window came to the front: notes whose lock freed meanwhile are taken now. */
  private onFront(): void {
    for (const e of this.entries.values()) {
      if (!e.idle || e.dead) continue;
      e.idle = false;
      void this.tryFree(e).then((got) => {
        if (!got && this.live(e) && !e.watch) this.watchFree(e);
      });
    }
  }

  /** Gives the lock up without a request (the caller could not make the note safe to edit). */
  giveUp(noteId: string): void {
    const e = this.entries.get(noteId.toUpperCase());
    if (e?.state !== "held") return;
    e.drop?.();
    this.setState(e, "moved");
  }

  /**
   * Runs `fn` while no other window edits the note: at once when this window holds it, else while holding a free lock
   * for the moment. A note another window edits is not touched (that window is asked to come to the front, unless
   * `quiet`).
   */
  async whileEditable<T>(
    noteId: string,
    fn: () => Promise<T>,
    o: { quiet?: boolean } = {},
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    const id = noteId.toUpperCase();
    const locks = this.deps.locks;
    if (!locks || this.state(id) === "held")
      return { ok: true, value: await this.busyWhile(id, fn) };
    const r = await locks.request(this.deps.lockName(id), { ifAvailable: true }, async (lock) =>
      lock ? { value: await this.whileHeldFor(id, () => this.busyWhile(id, fn)) } : NOT_FREE,
    );
    if (r === NOT_FREE) {
      // `quiet`: a background step that must not raise the window that edits the note.
      if (!o.quiet) this.deps.send({ type: "focus", noteId: id });
      return { ok: false };
    }
    return { ok: true, value: (r as { value: T }).value };
  }

  /**
   * Runs `fn`, a write this window does into the note on its own (recovery, restoring a revision). A take over that
   * asks for the note meanwhile is answered "busy" and waits until `fn` is done (it never steals under the write).
   */
  async busyWhile<T>(noteId: string, fn: () => Promise<T>): Promise<T> {
    const end = this.beginWork(noteId.toUpperCase());
    try {
      return await fn();
    } finally {
      end();
    }
  }

  private beginWork(id: string): () => void {
    let w = this.work.get(id);
    if (!w) {
      let end: () => void = () => undefined;
      const done = new Promise<void>((r) => (end = r));
      w = { n: 0, done, end };
      this.work.set(id, w);
    }
    const cur = w;
    cur.n++;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      if (--cur.n > 0) return;
      if (this.work.get(id) === cur) this.work.delete(id);
      cur.end();
    };
  }

  /**
   * Gets the notes for an action that changes them (trash): a note another window edits is asked to be handed over,
   * as a take over does, and this window holds it until `release()`. When one cannot be had, nothing is kept and the
   * result names the note and the reason (that window is asked to come to the front). With several notes only those
   * that some window holds are asked; the others are free, and a change to them is judged by the rev checks.
   */
  async acquire(
    noteIds: readonly string[],
  ): Promise<
    { ok: true; release: () => void } | { ok: false; reason: TakeoverFailure; noteId: string }
  > {
    const locks = this.deps.locks;
    let ids = [...new Set(noteIds.map((n) => n.toUpperCase()))];
    if (!locks) return { ok: true, release: () => undefined };
    const snapshot = ids.length > 1 ? await (locks as Partial<LockManager>).query?.() : undefined;
    if (snapshot) {
      const held = new Set((snapshot.held ?? []).map((h) => h.name));
      ids = ids.filter((id) => held.has(this.deps.lockName(id)) && !this.holds(id));
    }
    const claims: Claim[] = [];
    const ends: (() => void)[] = [];
    const release = (): void => {
      ends.forEach((f) => f());
      claims.forEach((c) => c.release());
    };
    for (const id of ids) {
      const c = this.claim(id);
      claims.push(c);
      await c.ready;
      // The state now, not the first attempt's: a note this window held and then lost to another window's take over
      // must be handed over again (else the change would run under that window's editor).
      if (c.state() !== "held") {
        const r = await this.takeOver(id);
        if (!r.ok) {
          release();
          return { ok: false, reason: r.reason, noteId: id };
        }
      }
      ends.push(this.beginWork(id));
    }
    return { ok: true, release };
  }

  /**
   * Asks the window that edits the note whether it has typed nothing yet and writes nothing (true: "idle"). False when
   * it says it is busy or does not answer within `ms`. The editing window is not stopped: should it type right after,
   * its next write is judged by the rev checks (a conflict, never an overwrite).
   */
  askIdle(noteId: string, ms: number = HANDOVER_TIMING.idleAskMs): Promise<boolean> {
    const id = noteId.toUpperCase();
    const set = this.idleReplies.get(id) ?? new Set();
    this.idleReplies.set(id, set);
    return new Promise<boolean>((resolve) => {
      const done = (v: boolean): void => {
        clearTimeout(timer);
        set.delete(fn);
        resolve(v);
      };
      const fn = (s: IdleStatus): void => done(s === "idle");
      const timer = setTimeout(() => done(false), ms);
      set.add(fn);
      this.deps.send({ type: "idle-ask", noteId: id, from: this.deps.ownId });
    });
  }

  // ---- the requesting side ----

  /**
   * The live session runtime names the notes whose editing another person's device holds (exclusive mode of a live
   * share): `fn` returns the remote policy for such a note, null otherwise. Null removes the hook.
   */
  setRemote(fn: ((noteId: string) => TakeoverPolicy | null) | null): void {
    this.remote = fn;
  }

  /**
   * Notes shared between the windows of this device (`fn` true): a window that waits for one takes its lock as soon
   * as it frees, whether or not it is in the front, and becomes the note's host. Null removes the hook.
   */
  setEager(fn: ((noteId: string) => boolean) | null): void {
    this.eager = fn;
    if (!fn) return;
    for (const e of this.entries.values()) {
      if (!e.idle || e.dead || !fn(e.id)) continue;
      e.idle = false;
      void this.tryFree(e).then((got) => {
        if (!got && this.live(e) && !e.watch) this.watchFree(e);
      });
    }
  }

  takeOver(noteId: string): Promise<TakeoverResult> {
    const remote = this.remote?.(noteId) ?? null;
    if (remote) return this.remoteTakeOver(remote);
    const e = this.entries.get(noteId.toUpperCase());
    if (!e) return Promise.resolve({ ok: false, reason: "unavailable" });
    if (e.state === "held") return Promise.resolve({ ok: true });
    if (!this.deps.locks) return Promise.resolve({ ok: true });
    e.taking ??= this.doTakeOver(e).finally(() => {
      e.taking = null;
    });
    return e.taking;
  }

  /**
   * Editing is held by another person's device: only its holder can hand it over (`remotePolicy`). The Web Lock of
   * this device is not involved: the live session's hub decides who edits.
   */
  private async remoteTakeOver(policy: TakeoverPolicy): Promise<TakeoverResult> {
    const io: TakeoverIo = { send: () => undefined, nextReply: () => Promise.resolve(null) };
    const outcome = await policy.negotiate(io);
    return outcome.go ? { ok: true } : { ok: false, reason: outcome.reason };
  }

  private async doTakeOver(e: Entry): Promise<TakeoverResult> {
    await e.ready;
    if (!this.live(e)) return { ok: false, reason: "unavailable" };
    if (e.state === "held") return { ok: true };
    // A lock that is free right now needs no negotiation.
    e.watch?.abort();
    e.watch = null;
    e.idle = false;
    if (await this.tryFree(e)) return { ok: true };
    if (!this.live(e)) return { ok: false, reason: "unavailable" };
    const set = this.replies.get(e.id) ?? new Set();
    this.replies.set(e.id, set);
    const mine: { fn: ((s: ReleaseStatus) => void) | null } = { fn: null };
    const io: TakeoverIo = {
      send: () => this.deps.send({ type: "release", noteId: e.id, from: this.deps.ownId }),
      nextReply: (ms) =>
        new Promise<ReleaseStatus | null>((resolve) => {
          const timer = setTimeout(() => {
            if (mine.fn) set.delete(mine.fn);
            resolve(null);
          }, ms);
          const fn = (s: ReleaseStatus): void => {
            clearTimeout(timer);
            set.delete(fn);
            resolve(s);
          };
          mine.fn = fn;
          set.add(fn);
        }),
    };
    let outcome: TakeoverOutcome;
    try {
      outcome = await this.deps.policy.negotiate(io);
    } finally {
      if (mine.fn) set.delete(mine.fn);
    }
    const cancel = (): void =>
      this.deps.send({ type: "release-cancel", noteId: e.id, from: this.deps.ownId });
    if (!outcome.go) {
      // The holder may still be writing for us: it keeps the note (and edits again) instead of letting it go.
      cancel();
      return this.fail(e, outcome.reason);
    }
    if (!this.live(e)) {
      // Closed or switched away meanwhile: nothing is taken; the holder edits again.
      cancel();
      return { ok: false, reason: "unavailable" };
    }
    const got = await new Promise<boolean>((resolve) => {
      // Also after a "released" answer: a window that waited for the lock in the background must not win it.
      this.requestHold(e, { steal: true }, resolve);
    });
    if (!got) {
      // Released while the steal was granted: the lock was given back at once; the former holder takes it again.
      cancel();
      return this.live(e) ? this.fail(e, "race") : { ok: false, reason: "unavailable" };
    }
    this.deps.send({ type: "taken", noteId: e.id, from: this.deps.ownId });
    return { ok: true };
  }

  private fail(e: Entry, reason: TakeoverFailure): TakeoverResult {
    this.deps.send({ type: "focus", noteId: e.id });
    // The holder keeps the note: this window waits for it to be free (the user can also retry).
    if ((e.state === "elsewhere" || e.state === "moved") && !e.watch) this.watchFree(e);
    return { ok: false, reason };
  }

  // ---- the holding side ----

  private onMessage(m: WindowsMessage): void {
    if (m.type === "release") {
      if (!this.deaf) void this.onRelease(m.noteId.toUpperCase(), m.from);
    } else if (m.type === "release-cancel") {
      const e = this.entries.get(m.noteId.toUpperCase());
      if (e?.yielding?.to === m.from) this.cancelYield(e, e.yielding);
      const w = this.waiting.get(`${m.noteId.toUpperCase()}|${m.from}`);
      if (w) w.cancelled = true;
    } else if (m.type === "idle-ask") {
      if (!this.deaf) this.onIdleAsk(m.noteId.toUpperCase(), m.from);
    } else if (m.type === "idle-reply") {
      if (m.to === this.deps.ownId)
        this.idleReplies.get(m.noteId.toUpperCase())?.forEach((fn) => fn(m.status));
    } else if (m.type === "release-reply") {
      if (m.to === this.deps.ownId)
        this.replies.get(m.noteId.toUpperCase())?.forEach((fn) => fn(m.status));
    } else if (m.type === "taken") {
      // This window gave the note up (or lost it): once the new holder is done it takes the note back.
      const e = this.entries.get(m.noteId.toUpperCase());
      if (e?.state === "moved" && !e.watch && !e.idle && m.from !== this.deps.ownId)
        this.watchFree(e);
    } else if (m.type === "focus") {
      // Also while handing over: a requester that gave up asks the window that keeps the note to come forward.
      const e = this.entries.get(m.noteId.toUpperCase());
      if (e && (e.state === "held" || e.yielding)) this.deps.focusSelf();
    }
  }

  /** The requester no longer takes the note: a holder that has not let it go edits again. */
  private cancelYield(e: Entry, y: Yielding): void {
    y.cancelled = true;
    if (!y.replied) return; // still writing: onRelease ends it and keeps the note
    if (e.yielding !== y) return;
    e.yielding = null;
    y.stop.abort();
    if (this.live(e) && e.drop) this.setState(e, "held");
  }

  /** Ends the handover when the requester's page goes away before it took the note. */
  private watchRequester(e: Entry, y: Yielding): void {
    const locks = this.deps.locks;
    const name = this.deps.writerLockName?.(y.to);
    if (!locks || name === undefined) return;
    locks
      .request(name, { signal: y.stop.signal }, () => {
        if (e.yielding === y) this.cancelYield(e, y);
        return undefined;
      })
      .catch(() => undefined);
  }

  /** Another window asks whether this one, which edits the note, has typed nothing yet. */
  private onIdleAsk(noteId: string, from: string): void {
    const e = this.entries.get(noteId);
    if (from === this.deps.ownId || e?.state !== "held" || e.yielding) return;
    const idle = !this.work.has(noteId) && this.holdsUnchanged(noteId);
    this.deps.send({ type: "idle-reply", noteId, to: from, status: idle ? "idle" : "busy" });
  }

  private async onRelease(noteId: string, from: string, busySent = false): Promise<void> {
    if (from === this.deps.ownId) return;
    const work = this.work.get(noteId);
    if (work && this.holdsLock(noteId)) {
      // This window holds the note and writes into it itself (recovery, restore, trash): the requester waits until
      // it is done. One "busy" per request: a second one would read as a failure on the requester's side.
      if (!busySent) this.deps.send({ type: "release-reply", noteId, to: from, status: "busy" });
      const key = `${noteId}|${from}`;
      const w = { cancelled: false };
      this.waiting.set(key, w);
      await work.done;
      if (this.waiting.get(key) === w) this.waiting.delete(key);
      if (w.cancelled) return;
      const now = this.entries.get(noteId);
      if (now?.state === "held" && now.drop) return this.onRelease(noteId, from, true);
      // The lock was only held for the work and is free now: the requester takes it.
      this.deps.send({ type: "release-reply", noteId, to: from, status: "released" });
      return;
    }
    const e = this.entries.get(noteId);
    if (!e) return;
    const reply = (status: ReleaseStatus): void =>
      this.deps.send({ type: "release-reply", noteId, to: from, status });
    if (e.yielding) {
      if (e.yielding.to !== from) reply("busy"); // handing over to another window already
      return;
    }
    if (e.state !== "held") return;
    const y: Yielding = { to: from, replied: false, cancelled: false, stop: new AbortController() };
    e.yielding = y;
    this.watchRequester(e, y);
    const jobs = [...this.hooks].map((h) => h(noteId)).filter((j) => j !== null);
    if (!busySent && jobs.some((j) => j.busy)) reply("busy");
    let failed = false;
    try {
      // A composition in progress ends first (its text is never cut off), then nothing more can be typed.
      await Promise.all(jobs.map((j) => j.settle()));
      if (e.yielding === y && e.drop) this.setState(e, "moved");
      await Promise.all(jobs.map((j) => j.write()));
    } catch (err) {
      console.warn("could not write the note before handing it over", err);
      failed = true;
    }
    if (e.yielding !== y) return; // stolen or released meanwhile: nothing left to hand over
    if (!this.live(e) || !e.drop) {
      e.yielding = null;
      y.stop.abort();
      reply(failed ? "failed" : "released"); // the lock is free already (this window let the note go)
      return;
    }
    if (failed || y.cancelled) {
      // The text could not be stored, or the requester gave up: this window keeps the note and edits on.
      e.yielding = null;
      y.stop.abort();
      this.setState(e, "held");
      if (failed) reply("failed");
      return;
    }
    // Stored. The lock stays here (read-only) until the requester takes it, gives up, or goes away.
    y.replied = true;
    reply("released");
  }
}
