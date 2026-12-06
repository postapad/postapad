// Who edits a note: one Web Lock per note (`postapad:note-<id>`, scoped to the profile by its name). A window edits a
// note only while it holds that lock; every other window shows the note read-only, and every other note stays
// editable. The main window, note windows and sticker editors all go through this module.
//
// Take over (the editing right of a note moves to the asking window):
//   1. The requester sends "release" on the windows channel and the TakeoverPolicy decides how to go on.
//   2. The holder makes its editor read-only, writes what it still holds, answers "released" and gives the lock up.
//      A write still in flight is answered with "busy" first; the requester then waits (bounded) for the end.
//   3. The requester takes the lock (the caller then reads the latest saved text before it allows edits).
//   If the holder stays silent (frozen, throttled in the background) the local policy steals the lock; the old
//   holder's request then rejects with AbortError, it turns read-only and its unsaved text stays in the pending
//   mirror, so a later write is judged by the rev checks of storage and can never replace the newer text.
//   If the holder is busy and does not finish in time, or the take over cannot be done safely, nothing is forced:
//   the result names the reason and the other window is asked to come to the front.
import type { ReleaseStatus, WindowsMessage } from "./route";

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
 *   local (this device): forced. The holder gets a very short window to write its text; whether or not it answers,
 *     the lock is taken. Only a holder that says it is busy saving is waited for, up to a bound.
 *   remote (another person's device, the sharing feature, not built): the holder is asked to accept or decline and
 *     editing moves only after it accepts; a decline leaves the requester read-only with a short notice
 *     (`{ go: false, reason: "declined" }`). Only a policy of that kind has to be added; nothing else changes.
 */
export interface TakeoverPolicy {
  negotiate(io: TakeoverIo): Promise<TakeoverOutcome>;
}

export const LOCAL_SILENT_MS = 300;
export const LOCAL_BUSY_MS = 1500;

export function localPolicy(silentMs = LOCAL_SILENT_MS, busyMs = LOCAL_BUSY_MS): TakeoverPolicy {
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

/** What a window registers so it can hand a note over: write now; `busy` when a write is in flight. */
export type YieldHook = (noteId: string) => { busy: boolean; done: Promise<void> } | null;

export interface EditLockDeps {
  locks: LockManager | undefined;
  lockName(noteId: string): string;
  /** Unique per page load. */
  ownId: string;
  send(msg: WindowsMessage): void;
  listen(fn: (m: WindowsMessage) => void): () => void;
  policy: TakeoverPolicy;
  /** Brings this window to the front (focus request from another window). */
  focusSelf(): void;
}

interface Entry {
  id: string;
  refs: number;
  state: LockState;
  /** Resolves the promise the lock callback returned: gives the lock up. */
  drop: (() => void) | null;
  watch: AbortController | null;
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

export class EditLocks {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();
  private readonly lostListeners = new Set<(id: string) => void>();
  private readonly hooks = new Set<YieldHook>();
  /** Tests: act as a window that does not answer (frozen or throttled in the background). */
  private deaf = false;
  setDeaf(on: boolean): void {
    this.deaf = on;
  }
  private readonly replies = new Map<string, Set<(s: ReleaseStatus) => void>>();

  constructor(private readonly deps: EditLockDeps) {
    deps.listen((m) => this.onMessage(m));
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }
  /** Called when this window lost a note's lock without answering a request (it was stolen). */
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

  private setState(e: Entry, s: LockState): void {
    if (e.state === s) return;
    e.state = s;
    this.listeners.forEach((fn) => fn());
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
        entry.watch?.abort();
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
      drop: null,
      watch: null,
      taking: null,
      ready: Promise.resolve("trying"),
    };
    if (!this.deps.locks) {
      e.state = "held"; // no Web Locks: cannot tell, behave as the only window
      e.ready = Promise.resolve("held");
      return e;
    }
    e.ready = this.tryFree(e).then((got) => {
      if (!got) this.watchFree(e);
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
        if (mine && isAbort(err) && this.entries.get(e.id) === e && e.state === "held") {
          // Stolen by another window: read-only now, unsaved text stays with the page (pending mirror).
          e.drop = null;
          this.setState(e, "moved");
          this.lostListeners.forEach((fn) => fn(e.id));
          this.watchFree(e); // waits behind the window that took the lock; read-only until then
        } else if (!mine) first(false);
      });
  }

  /** Waits (in the background) for the lock to be free, then takes it. */
  private watchFree(e: Entry): void {
    if (e.state !== "moved") this.setState(e, "elsewhere");
    const locks = this.deps.locks;
    if (!locks) return;
    e.watch?.abort();
    const ac = new AbortController();
    e.watch = ac;
    locks
      .request(this.deps.lockName(e.id), { mode: "shared", signal: ac.signal }, () => undefined)
      .then(async () => {
        if (ac.signal.aborted || this.entries.get(e.id) !== e || e.state === "held") return;
        e.watch = null;
        if (!(await this.tryFree(e)) && this.entries.get(e.id) === e) this.watchFree(e);
      })
      .catch(() => {
        // Our own abort ends the wait; a take over (steal) breaks it too, and then the note is still held: wait again.
        if (!ac.signal.aborted && this.entries.get(e.id) === e && e.state !== "held")
          this.watchFree(e);
      });
  }

  /** Gives the lock up without a request (the caller could not make the note safe to edit). */
  giveUp(noteId: string): void {
    const e = this.entries.get(noteId.toUpperCase());
    if (e?.state !== "held") return;
    e.drop?.();
    this.setState(e, "moved");
  }

  // ---- the requesting side ----

  takeOver(noteId: string): Promise<TakeoverResult> {
    const e = this.entries.get(noteId.toUpperCase());
    if (!e) return Promise.resolve({ ok: false, reason: "unavailable" });
    if (e.state === "held") return Promise.resolve({ ok: true });
    if (!this.deps.locks) return Promise.resolve({ ok: true });
    e.taking ??= this.doTakeOver(e).finally(() => {
      e.taking = null;
    });
    return e.taking;
  }

  private async doTakeOver(e: Entry): Promise<TakeoverResult> {
    await e.ready;
    if (e.state === "held") return { ok: true };
    // A lock that is free right now needs no negotiation.
    e.watch?.abort();
    e.watch = null;
    if (await this.tryFree(e)) return { ok: true };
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
    if (!outcome.go) return this.fail(e, outcome.reason);
    const got = await new Promise<boolean>((resolve) => {
      // Also after a "released" answer: a window that waited for the lock in the background must not win it.
      this.requestHold(e, { steal: true }, resolve);
    });
    if (!got) return this.fail(e, "race");
    this.deps.send({ type: "taken", noteId: e.id, from: this.deps.ownId });
    return { ok: true };
  }

  private fail(e: Entry, reason: TakeoverFailure): TakeoverResult {
    this.deps.send({ type: "focus", noteId: e.id });
    // A holder that was merely busy frees the lock later; the user retries (nothing is taken behind their back).
    if (e.state === "elsewhere" && !e.watch && reason !== "busy") this.watchFree(e);
    return { ok: false, reason };
  }

  // ---- the holding side ----

  private onMessage(m: WindowsMessage): void {
    if (m.type === "release") {
      if (!this.deaf) void this.onRelease(m.noteId, m.from);
    } else if (m.type === "release-reply") {
      if (m.to === this.deps.ownId) this.replies.get(m.noteId)?.forEach((fn) => fn(m.status));
    } else if (m.type === "taken") {
      // This window gave the note up (or lost it): once the new holder is done it takes the note back.
      const e = this.entries.get(m.noteId);
      if (e?.state === "moved" && !e.watch && m.from !== this.deps.ownId) this.watchFree(e);
    } else if (m.type === "focus") {
      if (this.state(m.noteId) === "held") this.deps.focusSelf();
    }
  }

  private async onRelease(noteId: string, from: string): Promise<void> {
    const e = this.entries.get(noteId);
    if (e?.state !== "held" || from === this.deps.ownId) return;
    const reply = (status: ReleaseStatus): void =>
      this.deps.send({ type: "release-reply", noteId, to: from, status });
    // Read-only first: nothing more can be typed while the text is written.
    this.setState(e, "moved");
    const jobs = [...this.hooks].map((h) => h(noteId)).filter((j) => j !== null);
    if (jobs.some((j) => j.busy)) reply("busy");
    try {
      await Promise.all(jobs.map((j) => j.done));
    } catch (err) {
      console.warn("could not write the note before handing it over", err);
      if (this.entries.get(noteId) === e && (e.state as LockState) === "moved" && e.drop)
        this.setState(e, "held");
      reply("failed");
      return;
    }
    if (this.entries.get(noteId) !== e || !e.drop) return; // stolen meanwhile: nothing left to give up
    e.drop();
    reply("released");
  }
}
