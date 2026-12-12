// The live note session runtime (docs/SYNC.md sections 8-10): hosts run the note's hub, guests keep a replica bound
// to their editor, and both talk over the `sync`, `awareness` and `policy` channels of a device session
// (docs/SESSION.md). DOM-free and transport-agnostic, so it runs in unit tests over in-memory links.
//
// Rules this file keeps:
// - Order is explicit. Every link delivers frames in order per channel; the in-process link between a host and its
//   own editor's replica is a FIFO pump that never re-enters. No timer orders anything.
// - Nothing typed is lost. A guest whose update the hub refuses (or whose lineage is gone and cannot be merged)
//   discards its replica, joins again and hands its own text to `conflict` (a `Conflict:` copy) when it differs.
// - Remote changes never land in a composition: everything received for a bound replica goes through the editor's
//   queue (`ReplicaSink`), and a replica is swapped for a new one only from inside that queue.
// - A guest never writes the note file; the host's hub is its only writer (the host editor's binding saves nothing).
import * as Y from "yjs";
import {
  NoteHub,
  ORIGIN,
  SYNC_MESSAGE,
  adoptFallback,
  decodeFrame,
  decodePolicyMessage,
  encodeFrame,
  fallbackMerge,
  isCaughtUp,
  materialize,
  newNoteDoc,
  persistHub,
  readLineage,
  rebase,
  type HubOutput,
  type Identity,
  type LineageInfo,
  type Mode,
  type Outgoing,
  type PeerId,
  type PolicyMessage,
  type Role,
  type SyncFrame,
  type YDocStore,
} from "@postapad/sync";
import type { GuestStore } from "./guest-store";
import { joinNote, splitForEditor } from "../editor/note-split";

export type CollabChannel = "sync" | "awareness" | "policy";
export const COLLAB_CHANNELS: readonly CollabChannel[] = ["sync", "awareness", "policy"];

/** One end of a link: frames sent here arrive, in order per channel, at the other end. */
export interface CollabLink {
  send(channel: CollabChannel, frame: Uint8Array): void;
}

// ---- frames on a device session: parts (docs/SYNC.md 10.1) ----

/** Bytes of a frame per channel message. */
export const PART_MAX = 4000;
/** Largest frame a receiver puts together: the hub's update limit plus room for framing. */
export const FRAME_MAX = 1024 * 1024 + 64 * 1024;

/** A frame as channel messages: `u8 more` + up to PART_MAX bytes each. */
export function splitParts(frame: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let at = 0;
  do {
    const end = Math.min(frame.length, at + PART_MAX);
    const part = new Uint8Array(1 + end - at);
    part[0] = end < frame.length ? 1 : 0;
    part.set(frame.subarray(at, end), 1);
    out.push(part);
    at = end;
  } while (at < frame.length);
  return out;
}

/** Puts parts back together; returns a whole frame, or null while parts are missing (or after a bad part). */
export class PartJoiner {
  private parts: Uint8Array[] = [];
  private size = 0;

  push(part: Uint8Array): Uint8Array | null {
    const more = part[0];
    if (part.length === 0 || (more !== 0 && more !== 1) || this.size + part.length > FRAME_MAX) {
      this.parts = [];
      this.size = 0;
      return null;
    }
    this.parts.push(part.subarray(1));
    this.size += part.length - 1;
    if (more === 1) return null;
    const out = new Uint8Array(this.size);
    let at = 0;
    for (const p of this.parts) {
      out.set(p, at);
      at += p.length;
    }
    this.parts = [];
    this.size = 0;
    return out;
  }
}

/** A session channel as the runtime needs it (the M6 `Channel`). */
export interface ChannelLike {
  send(message: Uint8Array): Promise<void>;
  onMessage(listener: (message: Uint8Array) => void): () => void;
}

/**
 * The three channels of a device session as a link. `open` must be called before the session starts, so nothing
 * the other device sends is dropped. Returns the link and the function that stops listening.
 */
export function sessionLink(
  open: (name: CollabChannel) => ChannelLike,
  onFrame: (channel: CollabChannel, frame: Uint8Array) => void,
): { link: CollabLink; close(): void } {
  const channels = new Map<CollabChannel, ChannelLike>();
  const offs: (() => void)[] = [];
  for (const name of COLLAB_CHANNELS) {
    const ch = open(name);
    channels.set(name, ch);
    const joiner = new PartJoiner();
    offs.push(
      ch.onMessage((m) => {
        const frame = joiner.push(m);
        if (frame) onFrame(name, frame);
      }),
    );
  }
  return {
    link: {
      send: (channel, frame) => {
        const ch = channels.get(channel);
        // The session keeps unsent messages across link changes; a closed session drops them (the replica holds
        // the text, and the next join carries it).
        for (const part of splitParts(frame)) ch?.send(part).catch(() => undefined);
      },
    },
    close: () => {
      for (const off of offs.splice(0)) off();
    },
  };
}

/**
 * The rate window of a hub the PWA hosts: one second, as on the server. Within it one guest may have
 * `HOST_HUB_LIMITS.maxUpdatesPerWindow` updates and as many step 1 requests applied; awareness has its own count, and
 * one over it is dropped, never refused. The window follows the clock, not the frames received, so a guest alone
 * with an idle host is limited by its rate only, never by the mix of its own frames. Which window a frame falls in
 * changes no result other than a `rate-limited` refusal, and that refusal loses nothing: the guest keeps its replica
 * and joins again after a pause (`GuestReplica`), which sends what the hub lacks.
 */
export const HOST_RATE_WINDOW_MS = 1000;

/** Hub limits for a PWA host (see `HOST_RATE_WINDOW_MS`): far above what typing, an IME or a held key sends. */
export const HOST_HUB_LIMITS = {
  maxUpdatesPerWindow: 100,
  maxRequestsPerWindow: 100,
  maxAwarenessPerWindow: 100,
} as const;

/** Delivers queued work in order; work queued while it runs waits for its turn (never re-entered). */
export class Pump {
  private readonly queue: (() => void)[] = [];
  private running = false;

  run(fn: () => void): void {
    this.queue.push(fn);
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length > 0) this.queue.shift()!();
    } finally {
      this.running = false;
    }
  }
}

// ---- awareness and policy frames ----

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

function writeVarUint(out: number[], n: number): void {
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
}

/** `varString noteId` + one y-protocols awareness update (docs/SYNC.md 10.4). */
export function encodeAwarenessFrame(noteId: string, update: Uint8Array): Uint8Array {
  const id = utf8.encode(noteId);
  const head: number[] = [];
  writeVarUint(head, id.length);
  const out = new Uint8Array(head.length + id.length + update.length);
  out.set(head, 0);
  out.set(id, head.length);
  out.set(update, head.length + id.length);
  return out;
}

export function decodeAwarenessFrame(
  frame: Uint8Array,
): { noteId: string; update: Uint8Array } | null {
  let len = 0;
  let shift = 1;
  let at = 0;
  for (;;) {
    if (at >= frame.length || at > 4) return null;
    const b = frame[at++]!;
    len += (b & 0x7f) * shift;
    shift *= 128;
    if (b < 0x80) break;
  }
  if (at + len > frame.length) return null;
  return {
    noteId: fromUtf8.decode(frame.subarray(at, at + len)),
    update: frame.subarray(at + len),
  };
}

export const encodePolicy = (m: PolicyMessage): Uint8Array => utf8.encode(JSON.stringify(m));
export const decodePolicy = (frame: Uint8Array): PolicyMessage | null =>
  decodePolicyMessage(fromUtf8.decode(frame));

// ---- the host ----

export interface HostDeps {
  readonly hub: NoteHub;
  /** The host's vault id (the key of the hub's persisted state). */
  readonly hubId: string;
  readonly store: YDocStore | null;
  /**
   * Writes the note file with the expected revision the runtime keeps. Resolves ok, or with the file now stored after
   * a revision conflict (the runtime has read it and knows its revision).
   */
  write(text: string): Promise<{ ok: true } | { ok: false; file: string }>;
  /**
   * A text that could not be merged with the file (an external change overlapping the session's): keep it.
   * Resolves `false` (or throws) when it could not be kept: then the file is not written over, and `refused` runs.
   */
  conflict(text: string): unknown;
  /** The session cannot write without losing text and has ended its writes: stop sharing the note. */
  refused?(): void;
  /** Something failed that is retried later (a write, the persisted state). */
  onError?(e: unknown): void;
  /** Milliseconds on a monotonic clock, for the rate window (default `performance.now`; tests pass their own). */
  now?(): number;
}

interface HostPeer {
  readonly link: CollabLink;
  readonly role: Role;
}

/** Runs the hub of one shared note: routes every hub output, writes the file and persists the state, in order. */
export class HostSession {
  private readonly peers = new Map<PeerId, HostPeer>();
  /**
   * Every hub call runs here, one at a time: a participant that answers from inside a delivery (the host's own
   * editor, over its in-process link) is handled after the current output has gone to everyone, never in the middle.
   */
  private readonly inbox = new Pump();
  private writing: Promise<void> | null = null;
  private persistQueued = false;
  private persisting: Promise<void> = Promise.resolve();
  private stopped = false;
  /** When the current rate window started (`HostDeps.now`); null before the first frame. */
  private windowStart: number | null = null;
  /** A conflict copy failed: nothing is written any more (the file holds text the copy would have kept). */
  private held = false;

  constructor(private readonly d: HostDeps) {}

  get hub(): NoteHub {
    return this.d.hub;
  }

  get noteId(): string {
    return this.d.hub.noteId;
  }

  /** A participant's connection (authenticated identity, role for this share). It receives nothing until it subscribes. */
  connect(peer: PeerId, identity: Identity, role: Role, link: CollabLink, trusted = false): void {
    if (this.stopped) return;
    this.peers.set(peer, { link, role });
    this.d.hub.connect(peer, identity, role, trusted);
  }

  isConnected(peer: PeerId): boolean {
    return this.peers.has(peer);
  }

  disconnect(peer: PeerId): void {
    this.inbox.run(() => {
      if (!this.peers.has(peer)) return;
      const out = this.d.hub.disconnect(peer);
      this.peers.delete(peer);
      this.route(out);
    });
  }

  /** One frame from a participant. */
  receive(peer: PeerId, channel: CollabChannel, frame: Uint8Array): void {
    this.inbox.run(() => {
      this.handle(peer, channel, frame);
    });
  }

  /**
   * The stored file changed outside the session (another window, a sync tool). It is rebased into the document, or
   * the note starts a new lineage and every participant joins again (docs/SYNC.md 6 and 7.3). `flush-first`: the
   * session has an unwritten change; settle, then call again.
   */
  externalChange(
    file: string,
    newLineageId: () => string,
  ): "unchanged" | "rebased" | "new-lineage" | "flush-first" {
    let kind: "unchanged" | "rebased" | "new-lineage" | "flush-first" = "unchanged";
    this.inbox.run(() => {
      if (this.stopped) return;
      const r = this.d.hub.externalChange(file);
      kind = r.kind;
      if (r.kind === "rebased") this.route(r.out);
      else if (r.kind === "new-lineage")
        this.route(this.d.hub.startNewLineage(file, newLineageId()));
    });
    return kind;
  }

  private handle(peer: PeerId, channel: CollabChannel, frame: Uint8Array): void {
    const p = this.peers.get(peer);
    if (!p || this.stopped) return;
    const hub = this.d.hub;
    const now = this.d.now ? this.d.now() : performance.now();
    if (this.windowStart === null || now - this.windowStart >= HOST_RATE_WINDOW_MS) {
      this.windowStart = now;
      hub.endRateWindow();
    }
    if (channel === "sync") {
      this.route(hub.handleFrame(peer, frame));
      return;
    }
    if (channel === "awareness") {
      const a = decodeAwarenessFrame(frame);
      if (a?.noteId === hub.noteId) this.route(hub.handleAwareness(peer, a.update));
      return;
    }
    const m = decodePolicy(frame);
    if (m) this.policy(peer, p, m);
  }

  /** Writes what is pending and the state; resolves when both are stored. */
  async settle(): Promise<void> {
    this.pumpWrites();
    while (this.writing) await this.writing;
    await this.persisting;
  }

  /** Ends the share: every participant is disconnected; what is pending is written. */
  async stop(): Promise<void> {
    for (const peer of [...this.peers.keys()]) this.disconnect(peer);
    this.stopped = true;
    await this.settle();
  }

  private policy(peer: PeerId, p: HostPeer, m: PolicyMessage): void {
    const hub = this.d.hub;
    const error = (noteId: string | null, request: string, reason: string): void =>
      this.sendTo(peer, "policy", encodePolicy({ t: "error", noteId, request, reason }));
    switch (m.t) {
      case "set-mode":
        if (p.role !== "owner") error(null, m.t, "not-owner");
        else this.route(hub.setMode(m.mode));
        return;
      case "block":
        if (m.noteId !== hub.noteId) error(m.noteId, m.t, "unknown-note");
        else if (p.role !== "owner") error(m.noteId, m.t, "not-owner");
        else this.route(hub.setBlocked(m.blocked));
        return;
      default: {
        const out = hub.handlePolicy(peer, m);
        if (out) this.route(out);
      }
    }
  }

  private sendTo(peer: PeerId, channel: CollabChannel, frame: Uint8Array): void {
    this.peers.get(peer)?.link.send(channel, frame);
  }

  private targets(o: Outgoing): PeerId[] {
    const subs = this.d.hub.subscribers();
    if (o.to === "all") return subs;
    if ("peer" in o.to) return [o.to.peer];
    const except = o.to.except;
    return subs.filter((p) => p !== except);
  }

  private route(out: HubOutput): void {
    for (const o of out.send) {
      const frame = o.channel === "policy" ? encodePolicy(o.message) : o.frame;
      for (const peer of this.targets(o)) this.sendTo(peer, o.channel, frame);
    }
    if (out.stateChanged) this.persist();
    if (out.changed) this.pumpWrites();
  }

  private persist(): void {
    const store = this.d.store;
    if (!store || this.persistQueued) return;
    this.persistQueued = true;
    this.persisting = this.persisting
      .then(async () => {
        this.persistQueued = false;
        await persistHub(this.d.hub, store, this.d.hubId);
      })
      .catch((e: unknown) => this.d.onError?.(e));
  }

  /** One write at a time, in order; a change made meanwhile is written after it (docs/SYNC.md 5.1). */
  private pumpWrites(): void {
    if (this.writing || this.held) return;
    const hub = this.d.hub;
    this.writing = (async () => {
      for (;;) {
        const w = hub.takeWrite();
        if (!w) break;
        // The state names this write before it starts: if this page ends after the write landed but before the
        // next persist, a reopen still knows the file holds the hub's own text (docs/SYNC.md 9).
        this.persist();
        await this.persisting;
        let r: { ok: true } | { ok: false; file: string };
        try {
          r = await this.d.write(w.text);
        } catch (e) {
          hub.writeFailed(w); // kept: written with the next change, or by `settle`
          this.persist(); // the state keeps the unwritten change (a reopen writes it again)
          this.d.onError?.(e);
          break;
        }
        if (r.ok) {
          hub.written(w);
          this.persist();
          continue;
        }
        const o = hub.resolveWriteConflict(w, r.file);
        if (o.kind === "conflict") {
          // The other text must be kept before ours goes over it. If it cannot be, nothing is written: the hub
          // stays dirty with the disk text it had, so the next open finds the overlap again.
          const kept = await Promise.resolve(this.d.conflict(o.external)).then(
            (ok) => ok !== false,
            () => false,
          );
          if (!kept) {
            this.held = true;
            hub.holdUnwritten(w.base);
            this.persist();
            this.d.onError?.(
              new Error("the other version could not be kept; the note is not written"),
            );
            this.d.refused?.();
            break;
          }
        } else
          this.inbox.run(() => {
            this.route(o.out);
          });
      }
    })().finally(() => {
      this.writing = null;
    });
  }
}

// ---- the guest replica ----

/** Where received changes go while the replica is bound to an editor: the editor's composition-safe queue. */
export interface ReplicaSink {
  /** Apply an update from the hub to the bound document; held while a composition is active. */
  receive(update: Uint8Array): void;
  /** Run `fn` after everything received so far, outside a composition. */
  defer(fn: () => void): void;
}

/** The view of a replica (an editor). */
export interface ReplicaView {
  /** Show `doc` (unbind the previous one first). Returns the sink for it. */
  bind(doc: Y.Doc): ReplicaSink;
}

export type GuestState = "connecting" | "live" | "offline";

export interface GuestEvents {
  awareness?(update: Uint8Array): void;
  policy?(m: PolicyMessage): void;
  /**
   * Text this participant typed that the hub refused, or that cannot be merged after its lineage ended: keep it (a
   * `Conflict:` copy). Never called with text equal to the hub's.
   */
  conflict(text: string, reason: string): void;
  state?(s: GuestState): void;
}

export interface GuestOptions {
  readonly noteId: string;
  /** The hub's vault id (the store key). */
  readonly hub: string;
  /** Persistence of the replica; null for the host's own editor (the hub persists). */
  readonly store: GuestStore | null;
  readonly events: GuestEvents;
  /** A new empty replica (tests pass fixed client ids). */
  readonly newDoc?: () => Y.Doc;
  /**
   * Runs `fn` after `ms` milliseconds; returns a function that cancels it. The join after a `rate-limited` refusal
   * waits on it (default `setTimeout`; tests pass their own).
   */
  readonly schedule?: (fn: () => void, ms: number) => () => void;
}

/** The first pause before joining again after a `rate-limited` refusal: one host rate window. */
export const RATE_RETRY_MS = 1000;
/** The longest pause; each refusal in a row doubles it up to this. */
export const RATE_RETRY_MAX_MS = 8000;

const defaultSchedule = (fn: () => void, ms: number): (() => void) => {
  const t = setTimeout(fn, ms);
  return () => {
    clearTimeout(t);
  };
};

interface Carry {
  readonly old: Y.Doc;
  /** `refused`: keep the text if it differs; `lineage`: offline fallback merge; `caught-up`: nothing to carry. */
  readonly kind: "refused" | "lineage" | "caught-up";
  readonly base: string;
  readonly reason: string;
}

export class GuestReplica {
  private doc: Y.Doc;
  private info: LineageInfo | null;
  private base: string;
  private link: CollabLink | null = null;
  private view: ReplicaView | null = null;
  private bound: Y.Doc | null = null;
  private sink: ReplicaSink | null = null;
  /** Something to show: a stored replica, or the first join done. */
  private showable: boolean;
  /** Answered the hub's step 1 on the current subscription: local changes now go out as updates. */
  private live = false;
  /** After a refusal or a lineage change: frames are ignored until the new `subscribed`. */
  private waiting = false;
  private hubVector: Uint8Array | null = null;
  private carry: Carry | null = null;
  private held: Uint8Array[] | null = null;
  /** Cancels the pending join after a `rate-limited` refusal. */
  private retry: (() => void) | null = null;
  /** `rate-limited` refusals since the last completed join (the pause doubles with each). */
  private limited = 0;
  private closed = false;
  private readonly newDoc: () => Y.Doc;

  private constructor(
    private readonly o: GuestOptions,
    doc: Y.Doc,
    info: LineageInfo | null,
    base: string,
  ) {
    this.newDoc = o.newDoc ?? (() => newNoteDoc());
    this.doc = doc;
    this.info = info;
    this.base = base;
    this.showable = info !== null;
    this.watch(doc);
  }

  /** Opens the replica of a note: the stored one (same hub), or an empty one that syncs from the hub. */
  static async open(o: GuestOptions): Promise<GuestReplica> {
    const stored = o.store ? await o.store.load(o.hub, o.noteId) : null;
    if (stored) return new GuestReplica(o, stored.doc, stored.info, stored.base);
    return new GuestReplica(o, (o.newDoc ?? (() => newNoteDoc()))(), null, "");
  }

  get noteId(): string {
    return this.o.noteId;
  }

  /** The current replica. */
  get ydoc(): Y.Doc {
    return this.doc;
  }

  /** The note text of the current replica. */
  text(): string {
    return materialize(this.doc);
  }

  /**
   * The document whose text this window has (the one its editor shows) and its fallback base: while joining afresh
   * after a refusal or a lineage change that is the old replica, not the new one that is still empty.
   */
  shown(): { readonly doc: Y.Doc; readonly base: string } {
    const c = this.carry;
    return c ? { doc: c.old, base: c.base } : { doc: this.doc, base: this.base };
  }

  isLive(): boolean {
    return this.live && this.link !== null;
  }

  /** Bind an editor (or none). The current replica is shown at once when it has something to show. */
  setView(view: ReplicaView | null): void {
    this.view = view;
    this.bound = null;
    this.sink = null;
    if (view && this.showable && !this.closed) this.bindCurrent();
  }

  /** A link to the hub came up: join (again) with the current lineage. */
  attach(link: CollabLink): void {
    if (this.closed) return;
    this.link = link;
    this.subscribe();
  }

  /** The link resumed after a drop, or moved: the join runs again and carries what either side missed. */
  resume(): void {
    if (this.link && !this.closed) this.subscribe();
  }

  /** The link ended. Local changes stay in the replica (and its store) and go out on the next join. */
  detachLink(): void {
    this.link = null;
    this.live = false;
    this.o.events.state?.("offline");
  }

  /** Leave the note: tells the hub, keeps the stored replica. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.link?.send("sync", encodeFrame({ kind: "unsubscribe", noteId: this.o.noteId }));
    this.closed = true;
    this.retry?.();
    this.retry = null;
    this.link = null;
    this.live = false;
    await this.o.store?.flush();
  }

  /** Browser tests: hold local updates (as on a link that stopped), then send them all. */
  holdOutgoing(on: boolean): void {
    if (on) {
      this.held ??= [];
      return;
    }
    const held = this.held ?? [];
    this.held = null;
    if (this.live) for (const u of held) this.sendY(SYNC_MESSAGE.update, u);
  }

  sendAwareness(update: Uint8Array): void {
    if (this.link && !this.waiting)
      this.link.send("awareness", encodeAwarenessFrame(this.o.noteId, update));
  }

  sendPolicy(m: PolicyMessage): void {
    this.link?.send("policy", encodePolicy(m));
  }

  /** One frame from the hub (any channel). */
  handle(channel: CollabChannel, frame: Uint8Array): void {
    if (this.closed) return;
    if (channel === "sync") {
      const f = decodeFrame(frame);
      if (f?.noteId === this.o.noteId) this.handleSync(f);
    } else if (channel === "awareness") {
      const a = decodeAwarenessFrame(frame);
      if (a?.noteId === this.o.noteId && !this.waiting) this.o.events.awareness?.(a.update);
    } else {
      const m = decodePolicy(frame);
      if (m) this.o.events.policy?.(m);
    }
  }

  handleSync(f: SyncFrame): void {
    switch (f.kind) {
      case "subscribed":
        this.waiting = false;
        this.info = { noteId: f.noteId, lineage: f.lineage, epoch: f.epoch };
        return;
      case "y":
        if (this.waiting) return;
        if (f.type === SYNC_MESSAGE.step1) this.answerStep1(f.payload);
        else this.applyRemote(f.payload, f.type === SYNC_MESSAGE.step2);
        return;
      case "refused":
        // `incomplete`: the hub asks again with a step 1 (answered above); nothing is at risk.
        if (this.waiting || f.reason === "incomplete") return;
        // Over the hub's rate: nothing of it was applied and nothing is wrong with the text. The replica stays;
        // the join runs again after a pause and sends what the hub lacks.
        if (f.reason === "rate-limited") {
          this.joinLater();
          return;
        }
        this.startCarry("refused", f.reason);
        return;
      case "lineage-changed": {
        const caught = isCaughtUp(Y.encodeStateVector(this.doc), f.stateVector);
        this.startCarry(this.info === null || caught ? "caught-up" : "lineage", "lineage");
        return;
      }
      default:
    }
  }

  // ---- internals ----

  /** Joins again after a pause, longer for each `rate-limited` refusal in a row. */
  private joinLater(): void {
    if (this.retry) return;
    const ms = Math.min(RATE_RETRY_MS * 2 ** this.limited, RATE_RETRY_MAX_MS);
    this.limited++;
    this.retry = (this.o.schedule ?? defaultSchedule)(() => {
      this.retry = null;
      if (this.link && !this.closed) this.subscribe();
    }, ms);
  }

  private subscribe(): void {
    this.retry?.();
    this.retry = null;
    this.live = false;
    this.hubVector = null;
    this.o.events.state?.("connecting");
    const info = this.carry ? null : this.info;
    this.link?.send(
      "sync",
      encodeFrame({
        kind: "subscribe",
        noteId: this.o.noteId,
        lineage: info?.lineage ?? "",
        epoch: info?.epoch ?? 0,
      }),
    );
  }

  private sendY(type: 0 | 1 | 2, payload: Uint8Array): void {
    this.link?.send("sync", encodeFrame({ kind: "y", noteId: this.o.noteId, type, payload }));
  }

  private answerStep1(hubVector: Uint8Array): void {
    this.hubVector = hubVector;
    this.sendY(SYNC_MESSAGE.step1, Y.encodeStateVector(this.doc));
    this.sendY(SYNC_MESSAGE.step2, Y.encodeStateAsUpdate(this.doc, hubVector));
    this.live = true;
  }

  private watch(doc: Y.Doc): void {
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (doc !== this.doc || this.closed) return;
      this.persist();
      if (origin === ORIGIN.remote || !this.live || this.waiting) return;
      if (this.held) this.held.push(update);
      else this.sendY(SYNC_MESSAGE.update, update);
    });
  }

  private applyRemote(update: Uint8Array, step2: boolean): void {
    const doc = this.doc;
    const after = (): void => {
      if (doc !== this.doc) return;
      if (step2) this.joined();
    };
    if (this.sink && this.bound === doc) {
      this.sink.receive(update);
      if (step2) this.sink.defer(after);
    } else {
      try {
        Y.applyUpdate(doc, update, ORIGIN.remote);
      } catch {
        return; // a damaged frame: the next join repairs what is missing
      }
      after();
    }
  }

  /** The hub's step 2 is in: the replica is in sync. */
  private joined(): void {
    this.limited = 0;
    if (this.hubVector && isCaughtUp(Y.encodeStateVector(this.doc), this.hubVector))
      this.base = this.text();
    this.o.events.state?.("live");
    if (this.carry) {
      this.finishCarry(this.carry);
      return;
    }
    if (!this.showable) {
      this.showable = true;
      if (this.view) this.bindCurrent();
    }
    this.persist();
  }

  private bindCurrent(): void {
    if (!this.view) return;
    this.bound = this.doc;
    this.sink = this.view.bind(this.doc);
  }

  /** The current replica is dropped (refused, or its lineage ended): join afresh on a new one. */
  private startCarry(kind: Carry["kind"], reason: string): void {
    if (!this.carry) {
      this.carry = { old: this.doc, kind, base: this.base, reason };
      this.doc = this.newDoc();
      this.watch(this.doc);
    }
    this.info = null;
    this.waiting = true;
    this.subscribe();
  }

  /** The new replica is in sync: show it, and keep what only the old one had (never lost, never written over). */
  private finishCarry(c: Carry): void {
    this.carry = null;
    const run = (): void => {
      const local = materialize(c.old);
      const remote = this.text();
      this.showable = true;
      if (this.view) this.bindCurrent();
      else {
        this.bound = null;
        this.sink = null;
      }
      c.old.destroy();
      if (c.kind === "refused") {
        if (local !== remote) this.o.events.conflict(local, c.reason);
      } else if (c.kind === "lineage") {
        const r = fallbackMerge({ base: c.base, local, remote });
        if (r.kind === "clean") {
          if (!adoptFallback(this.doc, r.text)) this.o.events.conflict(local, "lineage");
        } else if (r.kind === "conflict") this.o.events.conflict(local, r.reason);
      }
      this.base = this.text();
      this.persist();
    };
    // The editor still shows the old replica: swap it from inside its queue (never during a composition).
    if (this.sink && this.bound === c.old) this.sink.defer(run);
    else run();
  }

  private persist(): void {
    const store = this.o.store;
    if (!store || !this.info || this.carry || this.closed) return;
    store.save({
      ...this.info,
      hub: this.o.hub,
      doc: this.doc,
      base: this.base,
    });
  }
}

// ---- one device session: which frames go to which share ----

export interface EndpointDeps {
  /** The other device's identity (from its pair record: authenticated by the session). */
  readonly identity: Identity;
  /** The share this device hosts for `noteId` when it invites the other device. */
  hostFor(noteId: string): HostSession | null;
  /** This device's replica of `noteId` joined through this device session. */
  guestFor(noteId: string): GuestReplica | null;
  /** The other device invites this one to a live note, or stopped sharing it. */
  invited?(m: Extract<PolicyMessage, { t: "share" | "unshare" }>): void;
}

let nextPeer = 1;
/** A new connection handle (0 is never used: the host's own editor gets its own). */
export const newPeerId = (): PeerId => nextPeer++;

/** The live-sync side of one device session (both directions: notes this device hosts and notes it joined). */
export class CollabEndpoint {
  readonly peer: PeerId = newPeerId();
  private readonly hosts = new Set<HostSession>();
  private closed = false;

  constructor(
    readonly link: CollabLink,
    private readonly d: EndpointDeps,
  ) {}

  /** One frame from the other device. */
  receive(channel: CollabChannel, frame: Uint8Array): void {
    if (this.closed) return;
    if (channel === "policy") {
      const m = decodePolicy(frame);
      if (!m) return;
      if (m.t === "share" || m.t === "unshare") {
        this.d.invited?.(m);
        return;
      }
      if (m.t === "set-mode") {
        // Session-wide: only an owner may, and nobody else owns this device's shares.
        this.link.send(
          "policy",
          encodePolicy({ t: "error", noteId: null, request: m.t, reason: "not-owner" }),
        );
        return;
      }
      if (m.t === "state" || m.t === "error" || m.t.startsWith("takeover-")) {
        const noteId = "noteId" in m ? m.noteId : null;
        if (noteId === null) return;
        const host = this.hostOf(noteId);
        if (
          host &&
          (m.t === "takeover-request" || m.t === "takeover-answer" || m.t === "takeover-cancel")
        ) {
          host.receive(this.peer, "policy", frame);
          return;
        }
        this.d.guestFor(noteId)?.handle("policy", frame);
        return;
      }
      if (m.t === "block") {
        const host = this.hostOf(m.noteId);
        if (host) host.receive(this.peer, "policy", frame);
        else
          this.link.send(
            "policy",
            encodePolicy({ t: "error", noteId: m.noteId, request: m.t, reason: "unknown-note" }),
          );
      }
      return;
    }
    const noteId =
      channel === "sync"
        ? (decodeFrame(frame)?.noteId ?? null)
        : (decodeAwarenessFrame(frame)?.noteId ?? null);
    if (noteId === null) return;
    const host = this.hostOf(noteId);
    if (host) {
      host.receive(this.peer, channel, frame);
      return;
    }
    const guest = this.d.guestFor(noteId);
    if (guest) {
      guest.handle(channel, frame);
      return;
    }
    // Not shared with this device: a join is refused, anything else is dropped.
    const f = channel === "sync" ? decodeFrame(frame) : null;
    if (f?.kind === "subscribe")
      this.link.send("sync", encodeFrame({ kind: "refused", noteId, reason: "unknown-note" }));
  }

  /** The device session ended: this device leaves every hub it was connected to. */
  close(): void {
    this.closed = true;
    for (const h of this.hosts) h.disconnect(this.peer);
    this.hosts.clear();
  }

  /** A hosted share stopped: forget its connection. */
  dropHost(host: HostSession): void {
    if (this.hosts.delete(host)) host.disconnect(this.peer);
  }

  private hostOf(noteId: string): HostSession | null {
    const host = this.d.hostFor(noteId);
    if (!host) return null;
    if (!host.isConnected(this.peer)) {
      host.connect(this.peer, this.d.identity, "editor", this.link);
      this.hosts.add(host);
    }
    return host;
  }
}

// ---- a window that takes over hosting ----

/**
 * The store as a window that takes over hosting a note sees it: the note's record also holds `carried`, the state of
 * the replica that window edited as a guest, when both are of one lineage. The window that hosted before may have
 * ended before its last changes were persisted; the replica received them, so the reopened hub has them as its own
 * state (CRDT union: nothing in either is dropped, nothing doubled) instead of meeting them as text from outside.
 * Another lineage (or none) is left alone: the carried text then comes in with `carryText`.
 */
export function withCarriedState(store: YDocStore, carried: Uint8Array): YDocStore {
  return {
    get: async (hub, noteId) => {
      const rec = await store.get(hub, noteId);
      if (rec === null) return null;
      const probe = new Y.Doc();
      try {
        Y.applyUpdate(probe, carried);
        const info = readLineage(probe);
        if (info?.noteId !== rec.noteId || info.lineage !== rec.lineage) return rec;
        return { ...rec, update: Y.mergeUpdates([rec.update, carried]) };
      } catch {
        return rec; // a damaged state merges nothing; the text still comes in with carryText
      } finally {
        probe.destroy();
      }
    },
    put: (record) => store.put(record),
    delete: (hub, noteId) => store.delete(hub, noteId),
  };
}

/**
 * Puts the text a window carried over (`text`, typed from `base` on) into `doc`, the replica of its new hub, as an
 * edit of that window (sent to the hub and written like typing; not on the undo stack), merged by lines with what
 * the hub has (docs/SYNC.md 8). `base`: the snapshot the hub opened with when it took the replica's state, else the
 * replica's fallback base (its text when it last caught up with a hub). False: it overlaps what the hub has and was
 * not applied; the caller keeps it as a `Conflict:` copy.
 */
export function carryText(doc: Y.Doc, base: string, text: string): boolean {
  const r = fallbackMerge({ base, local: text, remote: materialize(doc) });
  if (r.kind === "unchanged") return true;
  if (r.kind === "conflict") return false;
  return rebase(doc, r.text, ORIGIN.external).kind !== "new-lineage";
}

/**
 * What an editor typed on top of `base` goes into `doc` before the editor is bound to it (carryText). `base` must be
 * the stored text the editor's text was loaded or saved as, never the file as it is now: an outside change the
 * editor has not reloaded would otherwise count as typed here and be undone. Only the body counts (the editor's
 * prefix is locked; metadata changes come from the store). Returns the typed text when it overlaps what `doc` has
 * (not applied: the caller keeps it as a `Conflict:` copy), else null.
 */
export function carryTyped(doc: Y.Doc, base: string, editorText: string): string | null {
  const { prefix, body } = splitForEditor(base);
  const now = splitForEditor(editorText).body;
  if (now === body) return null;
  const typed = joinNote(prefix, now);
  return carryText(doc, base, typed) ? null : typed;
}

// ---- the host's own editor: an in-process participant ----

/**
 * Connects `replica` to `host` as participant `peer` with `role`, through an in-order pump. `trusted`: the host's own
 * editor, which the hub's rate and reference limits do not apply to (tests connect limited guests with `false`).
 */
export function connectLocal(
  host: HostSession,
  replica: GuestReplica,
  identity: Identity,
  role: Role = "owner",
  peer: PeerId = 0,
  trusted = true,
): () => void {
  const pump = new Pump();
  let open = true;
  host.connect(
    peer,
    identity,
    role,
    {
      send: (channel, frame) => {
        const copy = frame.slice();
        pump.run(() => open && replica.handle(channel, copy));
      },
    },
    trusted,
  );
  replica.attach({
    send: (channel, frame) => {
      const copy = frame.slice();
      pump.run(() => open && host.receive(peer, channel, copy));
    },
  });
  return () => {
    if (!open) return;
    pump.run(() => host.disconnect(peer));
    open = false;
    replica.detachLink();
  };
}

/** The `share` invitation a host sends to an invited device. */
export const shareMessage = (
  noteId: string,
  hub: string,
  title: string,
  mode: Mode,
): PolicyMessage => ({ t: "share", noteId, hub, title, mode });
