// The per-note hub (docs/SYNC.md sections 2, 5, 6, 7 and 10): the holder of the vault runs one `NoteHub` per open
// note. Every sync, awareness and policy message goes through it; it checks guest messages (role, mode, block,
// identity, update checks), applies them, forwards them, stamps authors and tracks the identities behind each file
// write. Sans-IO: each call handles one message completely and returns everything to send, in order. Nothing
// depends on timers, and the hub never touches storage: the runtime performs the file write (`takeWrite` /
// `written`) and the state persistence (`persistHub`).
// Pure TypeScript over Yjs and lib0: no DOM, Node or Electron APIs.

import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";
import {
  ORIGIN,
  bodyString,
  checkGuestUpdate,
  createLineageDoc,
  hubRefs,
  materialize,
  newNoteDoc,
  prefix0Of,
  readAuthors,
  readFm,
  readLineage,
  stampAuthor,
  structCounts,
  type AuthorStamp,
  type LineageInfo,
  type UpdateRefusal,
} from "./doc";
import { decodeFrame, encodeFrame, SYNC_MESSAGE } from "./frames";
import { isSafeStateVector, isSafeUpdate } from "./guard";
import { fallbackMerge, nextEpoch, shouldCompact } from "./lineage";
import {
  writeRefusal,
  type Mode,
  type PolicyMessage,
  type PolicyRefusal,
  type PolicyState,
  type Role,
} from "./policy";
import { planRebase, rebase } from "./rebase";
import type { YDocStore } from "./store";

/** Session-local connection handle assigned by the runtime. */
export type PeerId = number;

/** Authenticated identity of a participant: from the session, never from a client message. */
export type Identity = AuthorStamp;

/** Every reason a hub refuses something (docs/SYNC.md 10.6). */
export type RefusalReason =
  | UpdateRefusal
  | PolicyRefusal
  | "client-id-taken"
  | "too-large"
  | "rate-limited"
  | "full"
  | "unknown-note";

export interface HubLimits {
  /** A single update (docs/SYNC.md 5.4: 1 MiB). */
  readonly maxUpdateBytes: number;
  /** The encoded document (8 MiB). */
  readonly maxDocBytes: number;
  /** One awareness state, as JSON. */
  readonly maxAwarenessBytes: number;
  /** Subscribers per note (8). */
  readonly maxParticipants: number;
  /**
   * Content updates one connection may send between two `endRateWindow()` calls. The runtime decides when a
   * window ends (a tick, a received batch): the hub itself never reads a clock. Default: unlimited.
   */
  readonly maxUpdatesPerWindow: number;
  /** Step 1 requests one connection may send per window (each costs the hub an encode). Default: unlimited. */
  readonly maxRequestsPerWindow: number;
  /**
   * Awareness messages one connection may send per window (each costs the hub a fan-out). One over the limit is
   * dropped, not refused: a presence state is replaced by the next one, so nothing is lost and the guest's replica
   * is not reset. Default: unlimited.
   */
  readonly maxAwarenessPerWindow: number;
  /** Awareness states one connection may hold at once (2). */
  readonly maxAwarenessPerPeer: number;
  /**
   * Distinct ids one update may name outside itself: origins, right origins and the ends of deleted ranges. The hub
   * indexes its body once per update and resolves each id by a binary search, so an id costs little however large
   * the note is; the cap only stops an update that names far more places than an edit does (65,536, the bound on
   * structs and on delete ranges per update).
   */
  readonly maxRefs: number;
  /**
   * What the ids one update names may cost in struct-list copies. An id that falls inside a struct splits it, and a
   * split copies the rest of that client's struct list, which the update's own splits make longer. So for every
   * client the work is the ids named in it times (the structs the hub holds for it plus those ids). A copy costs
   * about 0.8 ns per struct here and runs three times per update (two probe copies and the document); 2^27 keeps that
   * part of the worst accepted update near a third of a second. A note opened from a file is a few structs, so up to
   * about 11,000 ids of it pass; a client with 100,000 structs (a long history of typing) may be named about 1,300
   * times in one update.
   */
  readonly maxRefWork: number;
}

export const DEFAULT_LIMITS: HubLimits = {
  maxUpdateBytes: 1024 * 1024,
  maxDocBytes: 8 * 1024 * 1024,
  maxAwarenessBytes: 16 * 1024,
  maxParticipants: 8,
  maxUpdatesPerWindow: Number.POSITIVE_INFINITY,
  maxRequestsPerWindow: Number.POSITIVE_INFINITY,
  maxAwarenessPerWindow: Number.POSITIVE_INFINITY,
  maxAwarenessPerPeer: 2,
  maxRefs: 65_536,
  maxRefWork: 2 ** 27,
};

export interface HubOptions {
  /** The host's own identity, stamped on edits the host makes through `localEdit`. */
  readonly host: Identity;
  /** Fixed Yjs client id for the hub's first document (tests and fixtures). */
  readonly clientId?: number;
  readonly limits?: Partial<HubLimits>;
}

/** Where an outgoing message goes. Only subscribers of the note ever receive anything. */
export type Target = "all" | { readonly peer: PeerId } | { readonly except: PeerId };

export type Outgoing =
  /** An encoded `sync` frame (`encodeFrame`). */
  | { readonly channel: "sync"; readonly to: Target; readonly frame: Uint8Array }
  /** `varString noteId` + one y-protocols awareness update. */
  | { readonly channel: "awareness"; readonly to: Target; readonly frame: Uint8Array }
  /**
   * A `policy` channel message: `state`, or the `takeover-ask`, `takeover-result`, `takeover-withdrawn` and `error`
   * of an exclusive-mode handover (docs/SYNC.md 10.5).
   */
  | { readonly channel: "policy"; readonly to: Target; readonly message: PolicyMessage };

/** Everything one call produced, in send order. */
export interface HubOutput {
  readonly send: Outgoing[];
  /** Set when the input was refused: nothing of it was applied or forwarded. */
  readonly refused?: RefusalReason;
  /** The materialized file changed: a write is pending (`takeWrite`). */
  readonly changed: boolean;
  /** The document changed: persist the state (`persistHub`). */
  readonly stateChanged: boolean;
}

/** One identity behind a file write (revision author). */
export interface RevisionAuthor {
  readonly kind: "device" | "external";
  readonly deviceId: string | null;
  readonly name: string;
}

/** A file write the runtime must perform with the note's expected revision. */
export interface PendingWrite {
  readonly text: string;
  /** Identities whose changes went into `text` since the previous write. */
  readonly authors: readonly RevisionAuthor[];
  /** The text the hub knows to be on disk (merge base after a revision conflict). */
  readonly base: string;
}

export type ExternalOutcome =
  /** The file already equals the document. */
  | { readonly kind: "unchanged" }
  /** The document was rebased onto the file (origin `external`); `out` carries the update to subscribers. */
  | { readonly kind: "rebased"; readonly out: HubOutput }
  /**
   * The hub has a change the file does not have yet. Nothing was touched: write it (`takeWrite`, `written`), then
   * report the external change again (or call `resolveWriteConflict` when the write hit a revision conflict).
   */
  | { readonly kind: "flush-first" }
  /** The change cannot be expressed in this lineage: call `startNewLineage` with the file text. */
  | { readonly kind: "new-lineage" };

export type ConflictOutcome =
  /** The file and the hub's text agree after all (or the hub had nothing of its own): nothing to write. */
  | { readonly kind: "settled"; readonly out: HubOutput }
  /** Merged: the hub's text now holds both; write it again with the new revision. */
  | { readonly kind: "merged"; readonly out: HubOutput }
  /** Overlapping changes: the hub keeps its text (write it again). Keep `external` as a `Conflict:` copy. */
  | { readonly kind: "conflict"; readonly external: string };

interface Peer {
  readonly identity: Identity;
  role: Role;
  subscribed: boolean;
  updates: number;
  /** Step 1 requests in the current window. */
  requests: number;
  /** Awareness messages in the current window. */
  awareness: number;
  /** The host's own editor: not rate limited (it is the hub's own process, not a guest). */
  readonly trusted: boolean;
}

/** An open `takeover-request` (docs/SYNC.md 10.5): at most one per device and note. */
interface Takeover {
  readonly requester: PeerId;
  readonly requestId: string;
  /** The editor that was asked. */
  asked: PeerId;
}

interface AwarenessState {
  readonly peer: PeerId;
  clock: number;
  json: string;
}

interface AwarenessEntry {
  readonly client: number;
  readonly clock: number;
  readonly json: string;
}

/** Result of `resume`. */
export type ResumeOutcome =
  | { readonly kind: "external" }
  | { readonly kind: "pending" }
  | { readonly kind: "merged"; readonly out: HubOutput }
  | { readonly kind: "conflict"; readonly local: string };

const EMPTY_STATE_VECTOR = Y.encodeStateVector(new Y.Doc());

const NONE = { changed: false, stateChanged: false } as const;

export class NoteHub {
  private doc: Y.Doc;
  private info: LineageInfo;
  private readonly limits: HubLimits;
  private readonly host: Identity;
  private mode: Mode = "co-edit";
  private blocked = false;
  private editor: PeerId | null = null;
  private readonly peers = new Map<PeerId, Peer>();
  /** Yjs client id -> the connection that first used it in this session (docs/SYNC.md 5.3). */
  private readonly claims = new Map<number, PeerId>();
  private readonly awareness = new Map<number, AwarenessState>();
  /** Open takeover requests, oldest first. */
  private takeovers: Takeover[] = [];
  private lastText: string;
  private diskText: string;
  private dirty = false;
  private inFlight = false;
  private authorsSince = new Map<string, RevisionAuthor>();
  private previous: { lineage: string; stateVector: Uint8Array } | null = null;
  private inFlightText: string | null = null;

  private constructor(doc: Y.Doc, info: LineageInfo, diskText: string, options: HubOptions) {
    this.doc = doc;
    this.info = info;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.host = options.host;
    this.lastText = materialize(doc);
    this.diskText = diskText;
  }

  /** Opens a hub on a new lineage created from the stored file (docs/SYNC.md 3.2). */
  static open(file: string, info: LineageInfo, options: HubOptions): NoteHub {
    const doc = createLineageDoc(file, info, options.clientId);
    const hub = new NoteHub(doc, info, file, options);
    hub.assertMatches(file);
    return hub;
  }

  /**
   * Opens a hub on a persisted state. `file` is what is stored in the vault now; call `externalChange(file)`
   * afterwards so the document matches it before anyone joins.
   */
  static fromState(state: Uint8Array, file: string, options: HubOptions): NoteHub {
    const doc = newNoteDoc(options.clientId);
    Y.applyUpdate(doc, state, ORIGIN.hub);
    const info = readLineage(doc);
    if (info === null) throw new Error("persisted state holds no lineage");
    return new NoteHub(doc, info, file, options);
  }

  // ---- state ----

  get noteId(): string {
    return this.info.noteId;
  }

  get lineage(): LineageInfo {
    return this.info;
  }

  /** The hub's document (read it; change it only through the hub). */
  get ydoc(): Y.Doc {
    return this.doc;
  }

  /** The file text the document stands for. */
  text(): string {
    return this.lastText;
  }

  /** Encoded document state for persistence outside the vault. */
  encodeState(): Uint8Array {
    return Y.encodeStateAsUpdate(this.doc);
  }

  subscriberCount(): number {
    let n = 0;
    for (const p of this.peers.values()) if (p.subscribed) n++;
    return n;
  }

  currentMode(): Mode {
    return this.mode;
  }

  isBlocked(): boolean {
    return this.blocked;
  }

  /** The editor in `exclusive` mode. */
  currentEditor(): PeerId | null {
    return this.editor;
  }

  // ---- connections ----

  /**
   * Registers an authenticated connection. It receives nothing until it subscribes. `trusted` marks the host's own
   * editor, which the rate limits do not apply to.
   */
  connect(peer: PeerId, identity: Identity, role: Role, trusted = false): void {
    this.drop(peer, true);
    this.peers.set(peer, {
      identity,
      role,
      subscribed: false,
      updates: 0,
      requests: 0,
      awareness: 0,
      trusted,
    });
  }

  /** The connection ended: awareness, client id bindings and the editor role are released. */
  disconnect(peer: PeerId): HubOutput {
    return this.drop(peer, true);
  }

  // ---- policy ----

  /** Whether `peer` may write right now; the refusal reason otherwise. */
  writeRefusalOf(peer: PeerId): PolicyRefusal | "unknown-note" | null {
    const p = this.peers.get(peer);
    if (!p?.subscribed) return "unknown-note";
    return writeRefusal({
      role: p.role,
      mode: this.mode,
      blocked: this.blocked,
      isEditor: this.editor === peer,
    });
  }

  /** The effective policy for one subscriber (docs/SYNC.md 10.5 `state`). */
  policyStateOf(peer: PeerId): PolicyState {
    const editor =
      this.editor === null ? null : (this.peers.get(this.editor)?.identity.deviceId ?? null);
    return {
      t: "state",
      noteId: this.info.noteId,
      mode: this.mode,
      blocked: this.blocked,
      access: this.writeRefusalOf(peer) === null ? "edit" : "read",
      editor,
    };
  }

  /** Changes the session mode. Entering `exclusive` picks an editor; leaving it answers every open takeover request "not granted". */
  setMode(mode: Mode): HubOutput {
    this.mode = mode;
    this.editor = mode === "exclusive" ? this.pickEditor(this.editor) : null;
    const out = this.policyOutput();
    out.send.push(...this.settleTakeovers());
    return out;
  }

  /** "Block others' edits": updates from non-owners are refused and guests switch to read-only. */
  setBlocked(blocked: boolean): HubOutput {
    this.blocked = blocked;
    // A block takes the editor's turn from a non-owner: the editor is picked again.
    if (this.editor !== null && !this.canEdit(this.editor)) this.editor = this.pickEditor(null);
    const out = this.policyOutput();
    out.send.push(...this.settleTakeovers());
    return out;
  }

  /**
   * The authenticated role of a connection changed (a server member's role was edited). It applies to
   * the next message; the editor is picked again when it lost write access, and every subscriber gets
   * the effective policy again. Open takeover requests follow the new editor.
   */
  setRole(peer: PeerId, role: Role): HubOutput {
    const p = this.peers.get(peer);
    if (p) p.role = role;
    if (this.editor !== null && !this.canEdit(this.editor)) {
      this.editor = this.mode === "exclusive" ? this.pickEditor(null) : null;
    }
    const out = this.policyOutput();
    out.send.push(...this.settleTakeovers());
    return out;
  }

  // ---- exclusive-mode handover (docs/SYNC.md 10.5) ----

  /**
   * One `policy` channel message from `peer` about this note, when it is the hub's to handle: the three takeover
   * messages. `null` for everything else: the session mode and per-note blocks are the runtime's (it checks the
   * owner, stores them and calls `setMode` / `setBlocked`), and the hub-to-guest messages are never accepted from a
   * guest.
   */
  handlePolicy(peer: PeerId, m: PolicyMessage): HubOutput | null {
    if (m.t !== "takeover-request" && m.t !== "takeover-answer" && m.t !== "takeover-cancel") {
      return null;
    }
    if (m.noteId !== this.info.noteId) {
      // A request for another note is answered; an answer or a cancel changes nothing.
      return m.t === "takeover-request"
        ? policyError(peer, m.noteId, "takeover-request", "unknown-note")
        : this.empty();
    }
    switch (m.t) {
      case "takeover-request":
        return this.takeoverRequest(peer, m.requestId);
      case "takeover-answer":
        return this.takeoverAnswer(peer, m.requestId, m.accept);
      case "takeover-cancel":
        return this.takeoverCancel(peer, m.requestId);
    }
  }

  /**
   * `takeover-request`: `peer` asks the current editor for the note. The editor is asked (`takeover-ask`) and
   * decides; nothing is granted without its answer. A device has at most one open request per note: a newer one
   * replaces the older, which is answered "not granted". A re-sent request (same connection, same id) changes
   * nothing. Refused with an `error` when `peer` is not subscribed (`unknown-note`), cannot edit (`role-viewer`) or
   * the mode is not `exclusive` (`not-exclusive`). The requester that already is the editor is granted at once.
   */
  takeoverRequest(peer: PeerId, requestId: string): HubOutput {
    const REQUEST = "takeover-request";
    const note = this.info.noteId;
    const p = this.peers.get(peer);
    if (!p?.subscribed) return policyError(peer, note, REQUEST, "unknown-note");
    if (p.role === "viewer") return policyError(peer, note, REQUEST, "role-viewer");
    if (this.mode !== "exclusive") return policyError(peer, note, REQUEST, "not-exclusive");
    if (this.takeovers.some((t) => t.requester === peer && t.requestId === requestId)) {
      return this.empty();
    }
    const device = p.identity.deviceId;
    const send: Outgoing[] = [];
    const keep: Takeover[] = [];
    for (const t of this.takeovers) {
      if (this.peers.get(t.requester)?.identity.deviceId === device) {
        send.push(this.takeoverResult(t.requester, t.requestId, false));
        send.push(...this.withdrawn(t));
      } else {
        keep.push(t);
      }
    }
    this.takeovers = keep;
    if (this.editor !== null && this.editor !== peer) {
      const t: Takeover = { requester: peer, requestId, asked: this.editor };
      const a = this.takeoverAsk(t);
      if (a) send.push(a);
      this.takeovers.push(t);
    } else {
      // Already the editor, or nobody holds the note: granted.
      this.editor = peer;
      send.push(this.takeoverResult(peer, requestId, true));
      send.push(...this.policyOutput().send);
    }
    return { send, ...NONE };
  }

  /**
   * `takeover-answer` from the editor. Only the current editor's answer to a request it was asked counts; anything
   * else (a stale or forged answer) changes nothing. On accept the requester becomes the editor: `takeover-result`
   * (granted), then the new `state` to every subscriber, then the other open requests are put to the new editor.
   */
  takeoverAnswer(peer: PeerId, requestId: string, accept: boolean): HubOutput {
    if (this.editor !== peer) return this.empty();
    const i = this.takeovers.findIndex((t) => t.asked === peer && t.requestId === requestId);
    if (i < 0) return this.empty();
    const t = this.takeovers.splice(i, 1)[0]!;
    const granted = accept && this.canEdit(t.requester);
    const send: Outgoing[] = [this.takeoverResult(t.requester, t.requestId, granted)];
    if (granted) {
      this.editor = t.requester;
      send.push(...this.policyOutput().send);
      send.push(...this.settleTakeovers());
    }
    return { send, ...NONE };
  }

  /** `takeover-cancel`: the requester withdraws its open request; the editor it was put to is told (`takeover-withdrawn`). */
  takeoverCancel(peer: PeerId, requestId: string): HubOutput {
    const send: Outgoing[] = [];
    this.takeovers = this.takeovers.filter((t) => {
      if (t.requester !== peer || t.requestId !== requestId) return true;
      send.push(...this.withdrawn(t));
      return false;
    });
    return { send, ...NONE };
  }

  /** Open takeover requests, oldest first. */
  openTakeovers(): { readonly requester: PeerId; readonly requestId: string }[] {
    return this.takeovers.map((t) => ({ requester: t.requester, requestId: t.requestId }));
  }

  /** The subscribed connections, in connection order (to resolve `all` and `except` targets). */
  subscribers(): PeerId[] {
    const out: PeerId[] = [];
    for (const [id, p] of this.peers) if (p.subscribed) out.push(id);
    return out;
  }

  /** Starts a new rate window: every connection may send updates again. */
  endRateWindow(): void {
    for (const p of this.peers.values()) {
      p.updates = 0;
      p.requests = 0;
      p.awareness = 0;
    }
  }

  // ---- guest messages ----

  /** One `sync` channel frame from `peer` (docs/SYNC.md 10.2). */
  handleFrame(peer: PeerId, bytes: Uint8Array): HubOutput {
    const p = this.peers.get(peer);
    if (!p) return this.refuse(peer, "unknown-note");
    const f = decodeFrame(bytes);
    if (f === null) return this.refuse(peer, "malformed");
    if (f.noteId !== this.info.noteId) return this.refuse(peer, "unknown-note");
    switch (f.kind) {
      case "subscribe":
        return this.subscribe(peer, p, f.lineage);
      case "unsubscribe":
        return this.drop(peer, false);
      case "y":
        if (!p.subscribed) return this.refuse(peer, "unknown-note");
        if (f.type === SYNC_MESSAGE.step1) {
          if (++p.requests > this.limits.maxRequestsPerWindow && !p.trusted) {
            return this.refuse(peer, "rate-limited");
          }
          return this.answerStep1(peer, f.payload);
        }
        return this.applyGuestUpdate(peer, p, f.type, f.payload);
      default:
        // subscribed, refused and lineage-changed only travel from the hub to guests.
        return this.refuse(peer, "malformed");
    }
  }

  /**
   * One `awareness` channel message (the update after the note id). The hub replaces `user` with the
   * authenticated identity (docs/SYNC.md 5.3).
   */
  handleAwareness(peer: PeerId, update: Uint8Array): HubOutput {
    const p = this.peers.get(peer);
    if (!p?.subscribed) return this.refuse(peer, "unknown-note");
    // Over the window's limit the message is dropped unread: the next state replaces it anyway.
    if (++p.awareness > this.limits.maxAwarenessPerWindow && !p.trusted) return this.empty();
    const entries: AwarenessEntry[] = [];
    try {
      const d = decoding.createDecoder(update);
      const n = decoding.readVarUint(d);
      for (let i = 0; i < n; i++) {
        entries.push({
          client: decoding.readVarUint(d),
          clock: decoding.readVarUint(d),
          json: decoding.readVarString(d),
        });
      }
      if (decoding.hasContent(d)) return this.refuse(peer, "malformed");
    } catch {
      return this.refuse(peer, "malformed");
    }
    // Validate everything before changing anything.
    const parsed = new Map<number, Record<string, unknown> | null>();
    for (const e of entries) {
      if (!this.clientAllowed(peer, p.identity, e.client)) {
        return this.refuse(peer, "client-id-taken");
      }
      const owner = this.awareness.get(e.client);
      if (owner !== undefined && owner.peer !== peer) return this.refuse(peer, "client-id-taken");
      if (e.json.length > this.limits.maxAwarenessBytes) return this.refuse(peer, "too-large");
      if (e.json === "null") {
        parsed.set(e.client, null);
        continue;
      }
      let v: unknown;
      try {
        v = JSON.parse(e.json);
      } catch {
        return this.refuse(peer, "malformed");
      }
      if (typeof v !== "object" || v === null || Array.isArray(v)) {
        return this.refuse(peer, "malformed");
      }
      parsed.set(e.client, v as Record<string, unknown>);
    }
    // A connection holds at most a couple of states: the ones it has plus the new ids it names.
    let held = 0;
    for (const s of this.awareness.values()) if (s.peer === peer) held++;
    let fresh = 0;
    for (const [client, state] of parsed) {
      if (state !== null && this.awareness.get(client)?.peer !== peer) fresh++;
    }
    if (held + fresh > this.limits.maxAwarenessPerPeer) return this.refuse(peer, "too-large");
    const stamped: AwarenessEntry[] = [];
    for (const e of entries) {
      const prior = this.awareness.get(e.client);
      if (prior !== undefined && prior.clock >= e.clock) continue;
      const state = parsed.get(e.client) ?? null;
      let json = "null";
      if (state !== null) {
        const color = (state.user as { color?: unknown } | undefined)?.color;
        state.user = {
          deviceId: p.identity.deviceId,
          name: p.identity.name,
          ...(typeof color === "string" ? { color } : {}),
        };
        json = JSON.stringify(state);
      }
      if (!this.claims.has(e.client)) this.claims.set(e.client, peer);
      this.awareness.set(e.client, { peer, clock: e.clock, json });
      stamped.push({ client: e.client, clock: e.clock, json });
    }
    for (const [c, s] of this.awareness) if (s.json === "null") this.awareness.delete(c);
    const send: Outgoing[] = [];
    if (stamped.length > 0) {
      send.push({
        channel: "awareness",
        to: { except: peer },
        frame: this.awarenessFrame(stamped),
      });
    }
    return { send, ...NONE };
  }

  // ---- the host's own edits ----

  /**
   * Runs a local edit on the hub's document (the host typing, a metadata action) as one transaction with origin
   * `local`; the changes go to every subscriber and the file write becomes pending.
   */
  localEdit(edit: (doc: Y.Doc) => void): HubOutput {
    const updates = this.capture(() => {
      this.doc.transact(() => edit(this.doc), ORIGIN.local);
    });
    if (updates.length === 0) return this.empty();
    const send: Outgoing[] = updates.map((u) => this.yFrame(SYNC_MESSAGE.update, u, "all"));
    const stamps = this.capture(() => stampAuthor(this.doc, this.doc.clientID, this.host));
    for (const u of stamps) send.push(this.yFrame(SYNC_MESSAGE.update, u, "all"));
    return { send, changed: this.noteTextChange(this.host), stateChanged: true };
  }

  // ---- writing the file ----

  /**
   * The write to perform, if the file changed since the last acknowledged write. Call `written` when it
   * succeeded, `writeFailed` or `resolveWriteConflict` when it did not. While a write is in flight, the hub
   * refuses to rebase external changes (`flush-first`).
   */
  takeWrite(): PendingWrite | null {
    if (!this.dirty || this.inFlight) return null;
    this.dirty = false;
    this.inFlight = true;
    this.inFlightText = this.lastText;
    const authors = [...this.authorsSince.values()];
    this.authorsSince = new Map();
    return { text: this.lastText, authors, base: this.diskText };
  }

  /**
   * The text of the write in flight (null when none). Persisted with the state before the write starts: a hub that
   * ends between its write and the next persist leaves a file equal to it, which a reopen then counts as its own
   * disk text, not as an outside change (docs/SYNC.md 9).
   */
  writingText(): string | null {
    return this.inFlight ? this.inFlightText : null;
  }

  /** The write succeeded. A change made while it was in flight stays pending. */
  written(w: PendingWrite): void {
    this.inFlight = false;
    this.inFlightText = null;
    this.diskText = w.text;
  }

  /** The write failed for a reason other than an external edit: it is pending again. */
  writeFailed(w: PendingWrite): void {
    this.inFlight = false;
    this.inFlightText = null;
    this.dirty = true;
    for (const a of w.authors) this.addAuthor(a);
  }

  /**
   * The write hit a revision conflict: `file` is what is on disk now. The hub's unwritten change and the external
   * change are merged by lines (docs/SYNC.md 8, the same merge as the offline fallback), never overwritten.
   */
  resolveWriteConflict(w: PendingWrite, file: string): ConflictOutcome {
    this.writeFailed(w);
    this.diskText = file;
    if (this.lastText === file) {
      this.dirty = false;
      this.authorsSince = new Map();
      return { kind: "settled", out: this.empty() };
    }
    const r = fallbackMerge({ base: w.base, local: this.lastText, remote: file });
    if (r.kind === "conflict") return { kind: "conflict", external: file };
    const target = r.kind === "clean" ? r.text : file;
    const out = this.rebaseTo(target, ORIGIN.external);
    if (out === null) return { kind: "conflict", external: file };
    this.addAuthor({ kind: "external", deviceId: null, name: "" });
    if (target === file) {
      this.dirty = false;
      this.authorsSince = new Map();
      return { kind: "settled", out };
    }
    this.dirty = true;
    return { kind: "merged", out: { ...out, changed: true } };
  }

  /** Whether the hub has a change the file does not have yet (pending or in flight). */
  unwritten(): boolean {
    return this.dirty || this.inFlight;
  }

  /** The text the hub knows to be on disk. Persist it with the state (docs/SYNC.md 9). */
  diskBase(): string {
    return this.diskText;
  }

  /**
   * Settles a hub just opened with `fromState` against the file as stored now. `savedDisk` is the on-disk text the
   * hub knew when its state was persisted: a state ahead of it holds changes that never reached the file. They are
   * never dropped: they are written again (`pending`), merged with an external change by lines like the offline
   * fallback (docs/SYNC.md 8, `merged`), or handed back to keep as a copy (`conflict`; the hub is unchanged).
   * `external`: nothing is unwritten; report the file with `externalChange`.
   */
  resume(savedDisk: string, file: string): ResumeOutcome {
    const local = this.lastText;
    if (local === file || local === savedDisk) return { kind: "external" };
    if (file === savedDisk) {
      this.diskText = savedDisk;
      this.dirty = true;
      return { kind: "pending" };
    }
    const r = fallbackMerge({ base: savedDisk, local, remote: file });
    if (r.kind !== "clean") return { kind: "conflict", local };
    const out = this.rebaseTo(r.text, ORIGIN.external);
    if (out === null) return { kind: "conflict", local };
    this.diskText = file;
    this.addAuthor({ kind: "external", deviceId: null, name: "" });
    this.dirty = r.text !== file;
    return { kind: "merged", out: { ...out, changed: this.dirty } };
  }

  /**
   * A text that must not be overwritten could not be kept as a copy: the hub stays dirty and remembers `base` as
   * the disk text, so a later `resume` finds the overlap again.
   */
  holdUnwritten(base: string): void {
    this.inFlight = false;
    this.inFlightText = null;
    this.dirty = true;
    this.diskText = base;
  }

  // ---- external changes and lineages ----

  /**
   * The stored file changed outside the session (docs/SYNC.md 6). An unwritten change in the hub is never
   * overwritten: the answer is `flush-first`.
   */
  externalChange(file: string): ExternalOutcome {
    const plan = planRebase(prefix0Of(this.doc), readFm(this.doc), bodyString(this.doc), file);
    if (plan.kind === "same") {
      // Also the echo of the hub's own write.
      this.diskText = file;
      if (!this.inFlight) this.dirty = false;
      return { kind: "unchanged" };
    }
    if (this.dirty || this.inFlight) return { kind: "flush-first" };
    if (plan.kind === "new-lineage") return { kind: "new-lineage" };
    const out = this.rebaseTo(file, ORIGIN.external);
    if (out === null) return { kind: "new-lineage" };
    this.diskText = file;
    this.dirty = false;
    this.authorsSince = new Map();
    this.addAuthor({ kind: "external", deviceId: null, name: "" });
    return { kind: "rebased", out };
  }

  /**
   * Starts a new lineage from `file` (docs/SYNC.md 7.3) and tells every subscriber, who must subscribe again.
   * `lineage` is a fresh ULID. Throws while a change is unwritten: flush first.
   */
  startNewLineage(file: string, lineage: string): HubOutput {
    if (this.dirty || this.inFlight) {
      throw new Error("flush the unwritten change before a new lineage");
    }
    const old = this.info;
    const oldVector = Y.encodeStateVector(this.doc);
    const info: LineageInfo = { noteId: old.noteId, lineage, epoch: nextEpoch(old.epoch) };
    // Every subscriber must join again: open takeover requests end "not granted".
    const send: Outgoing[] = this.takeovers.flatMap((t) => [
      this.takeoverResult(t.requester, t.requestId, false),
      ...this.withdrawn(t),
    ]);
    this.takeovers = [];
    for (const [id, p] of this.peers) {
      if (!p.subscribed) continue;
      send.push({
        channel: "sync",
        to: { peer: id },
        frame: encodeFrame({
          kind: "lineage-changed",
          noteId: info.noteId,
          lineage,
          epoch: info.epoch,
          stateVector: oldVector,
        }),
      });
    }
    this.previous = { lineage: old.lineage, stateVector: oldVector };
    this.doc.destroy();
    this.doc = createLineageDoc(file, info);
    this.info = info;
    this.assertMatches(file);
    this.lastText = file;
    this.diskText = file;
    this.authorsSince = new Map();
    this.claims.clear();
    this.awareness.clear();
    this.editor = null;
    for (const p of this.peers.values()) p.subscribed = false;
    return { send, changed: false, stateChanged: true };
  }

  /**
   * Compaction at the end of a session (docs/SYNC.md 7.3): with no subscribers left and nothing unwritten, a
   * state much larger than the file is replaced by a new lineage. Returns whether it happened.
   */
  compactIfIdle(lineage: string): boolean {
    if (this.subscriberCount() > 0 || this.dirty || this.inFlight) return false;
    if (!shouldCompact(this.encodeState().length, this.lastText)) return false;
    this.startNewLineage(this.lastText, lineage);
    return true;
  }

  // ---- internals ----

  private assertMatches(file: string): void {
    if (materialize(this.doc) !== file) throw new Error("lineage does not materialize to the file");
  }

  private empty(): HubOutput {
    return { send: [], ...NONE };
  }

  private yFrame(type: 0 | 1 | 2, payload: Uint8Array, to: Target): Outgoing {
    return {
      channel: "sync",
      to,
      frame: encodeFrame({ kind: "y", noteId: this.info.noteId, type, payload }),
    };
  }

  private refuse(peer: PeerId, reason: RefusalReason, extra: Outgoing[] = []): HubOutput {
    const frame = encodeFrame({ kind: "refused", noteId: this.info.noteId, reason });
    return {
      send: [{ channel: "sync", to: { peer }, frame }, ...extra],
      refused: reason,
      ...NONE,
    };
  }

  /** Collects the updates the document emits while `fn` runs. */
  private capture(fn: () => unknown): Uint8Array[] {
    const out: Uint8Array[] = [];
    const h = (u: Uint8Array): void => {
      out.push(u);
    };
    this.doc.on("update", h);
    try {
      fn();
    } finally {
      this.doc.off("update", h);
    }
    return out;
  }

  private addAuthor(a: RevisionAuthor): void {
    this.authorsSince.set(JSON.stringify([a.kind, a.deviceId, a.name]), a);
  }

  /** After a change: refreshes the file text; returns whether the file changed (and records who changed it). */
  private noteTextChange(identity: Identity): boolean {
    const text = materialize(this.doc);
    if (text === this.lastText) return false;
    this.lastText = text;
    this.dirty = true;
    this.addAuthor({ kind: "device", deviceId: identity.deviceId, name: identity.name });
    return true;
  }

  private rebaseTo(file: string, origin: unknown): HubOutput | null {
    let kind = "same";
    const updates = this.capture(() => {
      kind = rebase(this.doc, file, origin).kind;
    });
    if (kind === "new-lineage") return null;
    this.lastText = materialize(this.doc);
    return {
      send: updates.map((u) => this.yFrame(SYNC_MESSAGE.update, u, "all")),
      changed: false,
      stateChanged: updates.length > 0,
    };
  }

  private pickEditor(current: PeerId | null): PeerId | null {
    if (current !== null && this.canEdit(current)) return current;
    for (const [id, p] of this.peers) if (p.role === "owner" && this.canEdit(id)) return id;
    for (const id of this.peers.keys()) if (this.canEdit(id)) return id;
    return null;
  }

  private policyOutput(): HubOutput {
    const send: Outgoing[] = [];
    for (const [id, p] of this.peers) {
      if (p.subscribed) {
        send.push({ channel: "policy", to: { peer: id }, message: this.policyStateOf(id) });
      }
    }
    return { send, ...NONE };
  }

  /** Whether `id` could write as the editor: the role and the block still apply. */
  private canEdit(id: PeerId): boolean {
    const p = this.peers.get(id);
    if (p?.subscribed !== true) return false;
    return (
      writeRefusal({ role: p.role, mode: this.mode, blocked: this.blocked, isEditor: true }) ===
      null
    );
  }

  private takeoverResult(requester: PeerId, requestId: string, granted: boolean): Outgoing {
    return {
      channel: "policy",
      to: { peer: requester },
      message: { t: "takeover-result", noteId: this.info.noteId, requestId, granted },
    };
  }

  private takeoverAsk(t: Takeover): Outgoing | null {
    const from = this.peers.get(t.requester);
    if (!from) return null;
    return {
      channel: "policy",
      to: { peer: t.asked },
      message: {
        t: "takeover-ask",
        noteId: this.info.noteId,
        requestId: t.requestId,
        from: { deviceId: from.identity.deviceId, name: from.identity.name },
      },
    };
  }

  /**
   * `takeover-withdrawn` to the editor `t` was put to, when it is still subscribed: the request ended, or moved on to
   * another editor, without that editor's answer (docs/SYNC.md 10.5).
   */
  private withdrawn(t: Takeover): Outgoing[] {
    if (this.peers.get(t.asked)?.subscribed !== true) return [];
    return [
      {
        channel: "policy",
        to: { peer: t.asked },
        message: { t: "takeover-withdrawn", noteId: this.info.noteId, requestId: t.requestId },
      },
    ];
  }

  /**
   * After the mode, a role or the editor changed: every open request whose requester may no longer become the
   * editor (mode not `exclusive`, no edit access) is answered "not granted"; a requester that has become the editor
   * is answered "granted" (its `state` was sent with the change); a request whose editor changed is put to the new
   * editor. Nothing else is answered: a request never ends by itself.
   */
  private settleTakeovers(): Outgoing[] {
    const send: Outgoing[] = [];
    const open = this.takeovers;
    this.takeovers = [];
    for (const t of open) {
      if (this.mode !== "exclusive" || !this.canEdit(t.requester)) {
        send.push(this.takeoverResult(t.requester, t.requestId, false));
        send.push(...this.withdrawn(t));
        continue;
      }
      if (this.editor === t.requester) {
        send.push(this.takeoverResult(t.requester, t.requestId, true));
        send.push(...this.withdrawn(t));
        continue;
      }
      if (this.editor !== null && this.editor !== t.asked) {
        send.push(...this.withdrawn(t));
        t.asked = this.editor;
        const a = this.takeoverAsk(t);
        if (a) send.push(a);
      }
      // Asked already, or nobody holds the note yet: it waits.
      this.takeovers.push(t);
    }
    return send;
  }

  private subscribe(peer: PeerId, p: Peer, lineage: string): HubOutput {
    if (lineage !== "" && lineage !== this.info.lineage) {
      // The guest's lineage is gone: tell it where the old one ended (when known) so it can run the fallback.
      const sv =
        this.previous?.lineage === lineage ? this.previous.stateVector : EMPTY_STATE_VECTOR;
      return {
        send: [
          {
            channel: "sync",
            to: { peer },
            frame: encodeFrame({
              kind: "lineage-changed",
              noteId: this.info.noteId,
              lineage: this.info.lineage,
              epoch: this.info.epoch,
              stateVector: sv,
            }),
          },
        ],
        ...NONE,
      };
    }
    if (!p.subscribed && this.subscriberCount() >= this.limits.maxParticipants) {
      return this.refuse(peer, "full");
    }
    p.subscribed = true;
    if (this.mode === "exclusive" && this.editor === null) this.editor = this.pickEditor(null);
    const send: Outgoing[] = [
      {
        channel: "sync",
        to: { peer },
        frame: encodeFrame({
          kind: "subscribed",
          noteId: this.info.noteId,
          lineage: this.info.lineage,
          epoch: this.info.epoch,
          access: this.writeRefusalOf(peer) === null ? "edit" : "read",
        }),
      },
      this.yFrame(SYNC_MESSAGE.step1, Y.encodeStateVector(this.doc), { peer }),
    ];
    const states = [...this.awareness].map(([client, s]) => ({
      client,
      clock: s.clock,
      json: s.json,
    }));
    if (states.length > 0) {
      send.push({ channel: "awareness", to: { peer }, frame: this.awarenessFrame(states) });
    }
    // The editor may have changed, so everyone's effective access is sent again.
    send.push(...this.policyOutput().send);
    return { send, ...NONE };
  }

  private answerStep1(peer: PeerId, stateVector: Uint8Array): HubOutput {
    // Checked first, as the Rust hub does: the state vector is untrusted bytes.
    if (!isSafeStateVector(stateVector)) return this.refuse(peer, "malformed");
    let diff: Uint8Array;
    try {
      diff = Y.encodeStateAsUpdate(this.doc, stateVector);
    } catch {
      return this.refuse(peer, "malformed");
    }
    return { send: [this.yFrame(SYNC_MESSAGE.step2, diff, { peer })], ...NONE };
  }

  /** A Yjs client id may be used by `peer` unless the hub or another connection owns it. */
  private clientAllowed(peer: PeerId, identity: Identity, client: number): boolean {
    if (client === this.doc.clientID) return false;
    const owner = this.claims.get(client);
    if (owner !== undefined) return owner === peer;
    // A stamp from an earlier session binds the id to that device (a guest reconnecting after a hub restart).
    const stamp = readAuthors(this.doc).get(client);
    return stamp === undefined || stamp.deviceId === identity.deviceId;
  }

  private applyGuestUpdate(peer: PeerId, p: Peer, type: number, bytes: Uint8Array): HubOutput {
    // Counted and checked before anything decodes the bytes or copies the document: a guest over its rate, or one
    // without write access, costs the hub no more than this.
    if (++p.updates > this.limits.maxUpdatesPerWindow && !p.trusted) {
      return this.refuse(peer, "rate-limited");
    }
    if (bytes.length > this.limits.maxUpdateBytes) return this.refuse(peer, "too-large");
    const why = this.writeRefusalOf(peer);
    if (why !== null) {
      // A guest without write access still answers the hub's step 1 when it joins. That step 2 is accepted (and
      // ignored) only when it brings nothing the hub lacks; reading it costs one decode of its own bytes, never a
      // copy of the document. An update message is refused unread.
      if (type === SYNC_MESSAGE.step2 && this.addsNothing(bytes)) return this.empty();
      return this.refuse(peer, why);
    }

    // Bounded and well-formed before Yjs decodes any of it (the twin of the Rust scan).
    if (!isSafeUpdate(bytes)) return this.refuse(peer, "malformed");
    let structs: ReturnType<typeof Y.decodeUpdate>["structs"];
    let refs: Map<number, number>;
    try {
      const decoded = Y.decodeUpdate(bytes);
      structs = decoded.structs;
      refs = hubRefs(structs, decoded.ds);
    } catch {
      return this.refuse(peer, "malformed");
    }
    // The host's own editor is not capped: it is the hub's own process.
    if (!p.trusted && this.overRefBudget(refs)) return this.refuse(peer, "malformed");
    const hubVector = Y.decodeStateVector(Y.encodeStateVector(this.doc));
    const newClients = new Set<number>();
    for (const s of structs) {
      if (s.id.clock + s.length > (hubVector.get(s.id.client) ?? 0)) newClients.add(s.id.client);
    }

    // Is there anything new? A re-sent update is accepted and ignored.
    const probe = newNoteDoc();
    try {
      Y.applyUpdate(probe, Y.encodeStateAsUpdate(this.doc));
      Y.applyUpdate(probe, bytes);
      const pending = probe.store.pendingStructs !== null || probe.store.pendingDs !== null;
      if (!pending && Y.equalSnapshots(Y.snapshot(this.doc), Y.snapshot(probe))) {
        return this.empty();
      }
      if (!pending && Y.encodeStateAsUpdate(probe).length > this.limits.maxDocBytes) {
        return this.refuse(peer, "too-large");
      }
    } catch {
      return this.refuse(peer, "malformed");
    } finally {
      probe.destroy();
    }

    for (const c of newClients) {
      if (!this.clientAllowed(peer, p.identity, c)) return this.refuse(peer, "client-id-taken");
    }
    const check = checkGuestUpdate(this.doc, bytes);
    if (!check.ok) {
      // An update that depends on changes the hub lacks: the guest runs the join again.
      const extra =
        check.reason === "incomplete"
          ? [this.yFrame(SYNC_MESSAGE.step1, Y.encodeStateVector(this.doc), { peer })]
          : [];
      return this.refuse(peer, check.reason, extra);
    }

    Y.applyUpdate(this.doc, bytes, ORIGIN.remote);
    const send: Outgoing[] = [this.yFrame(SYNC_MESSAGE.update, bytes, { except: peer })];
    for (const c of newClients) this.claims.set(c, peer);
    const stamps = this.capture(() => {
      for (const c of newClients) stampAuthor(this.doc, c, p.identity);
    });
    for (const u of stamps) send.push(this.yFrame(SYNC_MESSAGE.update, u, "all"));
    return { send, changed: this.noteTextChange(p.identity), stateChanged: true };
  }

  /** Whether the ids an update names (`hubRefs`) are over `maxRefs` or `maxRefWork`. Twin of the Rust check. */
  private overRefBudget(refs: ReadonlyMap<number, number>): boolean {
    let count = 0;
    for (const n of refs.values()) count += n;
    if (count > this.limits.maxRefs) return true;
    if (count === 0) return false;
    const structs = structCounts(this.doc, refs.keys());
    let work = 0;
    for (const [client, n] of refs) work += n * ((structs.get(client) ?? 0) + n);
    return work > this.limits.maxRefWork;
  }

  /**
   * Whether applying `bytes` would change nothing in the hub's document: no struct reaches past its state vector
   * and every deletion is already deleted there. The document's delete set is read only when the update deletes
   * something; the document is never copied. Twin of Rust `UpdateScan::adds_nothing`.
   */
  private addsNothing(bytes: Uint8Array): boolean {
    if (!isSafeUpdate(bytes)) return false;
    let decoded: ReturnType<typeof Y.decodeUpdate>;
    try {
      decoded = Y.decodeUpdate(bytes);
    } catch {
      return false;
    }
    const vector = Y.decodeStateVector(Y.encodeStateVector(this.doc));
    for (const s of decoded.structs) {
      if (s.id.clock + s.length > (vector.get(s.id.client) ?? 0)) return false;
    }
    let deleted: ReturnType<typeof Y.createDeleteSetFromStructStore> | null = null;
    for (const [client, items] of decoded.ds.clients) {
      for (const it of items) {
        if (it.len <= 0) continue;
        deleted ??= Y.createDeleteSetFromStructStore(this.doc.store);
        if (!covered(deleted.clients.get(client) ?? [], it.clock, it.len)) return false;
      }
    }
    return true;
  }

  private awarenessFrame(entries: readonly AwarenessEntry[]): Uint8Array {
    const e = encoding.createEncoder();
    encoding.writeVarString(e, this.info.noteId);
    encoding.writeVarUint(e, entries.length);
    for (const x of entries) {
      encoding.writeVarUint(e, x.client);
      encoding.writeVarUint(e, x.clock);
      encoding.writeVarString(e, x.json);
    }
    return encoding.toUint8Array(e);
  }

  /** Removes a subscription (`remove` false) or the whole connection. */
  private drop(peer: PeerId, remove: boolean): HubOutput {
    const p = this.peers.get(peer);
    if (!p) return this.empty();
    const send: Outgoing[] = [];
    const cleared: AwarenessEntry[] = [];
    for (const [client, s] of this.awareness) {
      if (s.peer !== peer) continue;
      cleared.push({ client, clock: s.clock + 1, json: "null" });
      this.awareness.delete(client);
    }
    if (cleared.length > 0) {
      send.push({
        channel: "awareness",
        to: { except: peer },
        frame: this.awarenessFrame(cleared),
      });
    }
    for (const [c, owner] of this.claims) if (owner === peer) this.claims.delete(c);
    // Its own open requests go with it, unanswered (nobody is left to tell); the editor they were put to is told.
    this.takeovers = this.takeovers.filter((t) => {
      if (t.requester !== peer) return true;
      if (t.asked !== peer) send.push(...this.withdrawn(t));
      return false;
    });
    p.subscribed = false;
    if (remove) this.peers.delete(peer);
    if (this.editor === peer) {
      this.editor = this.mode === "exclusive" ? this.pickEditor(null) : null;
      send.push(...this.policyOutput().send);
      send.push(...this.settleTakeovers());
    }
    return { send, ...NONE };
  }
}

/** A policy request that is not allowed (docs/SYNC.md 10.5 `error`); `noteId` is the note the request named. */
function policyError(peer: PeerId, noteId: string, request: string, reason: string): HubOutput {
  return {
    send: [{ channel: "policy", to: { peer }, message: { t: "error", noteId, request, reason } }],
    ...NONE,
  };
}

/** Whether the sorted, non-overlapping delete items cover `[clock, clock + len)`. */
function covered(
  items: readonly { readonly clock: number; readonly len: number }[],
  clock: number,
  len: number,
): boolean {
  const end = clock + len;
  let at = clock;
  for (const it of items) {
    if (it.clock + it.len <= at) continue;
    if (it.clock > at) return false;
    at = it.clock + it.len;
    if (at >= end) return true;
  }
  return at >= end;
}

// ---- persistence hook ----

/**
 * Writes the hub's CRDT state to the store (docs/SYNC.md 9) with the text the hub knows to be on disk and whether
 * it holds a change the file lacks. Call after each output with `stateChanged` and after each write, in order.
 */
export async function persistHub(hub: NoteHub, store: YDocStore, hubId: string): Promise<void> {
  const writing = hub.writingText();
  await store.put({
    ...hub.lineage,
    hub: hubId,
    update: hub.encodeState(),
    base: hub.diskBase(),
    dirty: hub.unwritten(),
    ...(writing !== null ? { writing } : {}),
  });
}

export interface OpenFromStoreOptions {
  readonly store: YDocStore;
  /** Vault id of the hub: the first half of the store key. */
  readonly hubId: string;
  readonly noteId: string;
  /** The file as stored in the vault now. */
  readonly file: string;
  /** Mints a ULID for a new lineage. */
  readonly newLineageId: () => string;
  readonly hub: HubOptions;
  /**
   * Keeps a text of the saved state that overlaps an external change as a `Conflict:` copy; resolves whether it
   * was stored. Without it (or when it resolves false) such a note is refused (`HubOpenRefused`), never opened
   * over the file.
   */
  readonly keepCopy?: (text: string) => Promise<boolean>;
}

/** The note cannot be opened without losing text: the saved state holds changes that could not be kept. */
export class HubOpenRefused extends Error {
  constructor() {
    super("the saved state holds changes that could not be kept; the note was not opened");
    this.name = "HubOpenRefused";
  }
}

/**
 * The text a reopened hub takes as the disk text: a file equal to the stored `writing` text is the hub's own
 * write that landed before its state was stored, so it is the disk text; otherwise the stored `base`. Twin of
 * `resume_disk_text` in the Rust server; both run fixtures/sync/writing.json.
 */
export function resumeDiskText(base: string, writing: string | null, file: string): string {
  return writing !== null && writing === file ? file : base;
}

/**
 * Opens the hub of a note: from the persisted state when there is one that matches the file or can be rebased
 * onto it, else on a new lineage created from the file (docs/SYNC.md 7.3).
 */
export async function openNoteHub(o: OpenFromStoreOptions): Promise<NoteHub> {
  const stored = await o.store.get(o.hubId, o.noteId);
  if (stored !== null) {
    let hub: NoteHub | null = null;
    try {
      hub = NoteHub.fromState(stored.update, o.file, o.hub);
    } catch {
      // A damaged cache costs only a new lineage.
    }
    if (hub !== null && hub.noteId === o.noteId) {
      // A state ahead of the file holds changes that never reached it: settle them first (docs/SYNC.md 9).
      // The hub's own write that landed after its last persist is its disk text, not an outside change.
      const disk = resumeDiskText(stored.base, stored.writing ?? null, o.file);
      const r = hub.resume(disk, o.file);
      if (r.kind === "conflict") {
        if (!o.keepCopy || !(await o.keepCopy(r.local).catch(() => false))) {
          throw new HubOpenRefused();
        }
      }
      if (r.kind === "pending") return hub;
      if (r.kind === "merged") {
        await persistHub(hub, o.store, o.hubId);
        return hub;
      }
      if (hub.externalChange(o.file).kind === "new-lineage") {
        hub.startNewLineage(o.file, o.newLineageId());
      }
      if (r.kind === "conflict") await persistHub(hub, o.store, o.hubId);
      return hub;
    }
  }
  const info: LineageInfo = {
    noteId: o.noteId,
    lineage: o.newLineageId(),
    epoch: nextEpoch(stored?.epoch ?? null),
  };
  return NoteHub.open(o.file, info, o.hub);
}
