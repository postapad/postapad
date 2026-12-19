// The broker: answers a plugin's requests (docs/PLUGINS.md sections 5 and 6) once the connection's gate has checked the
// method, the permission, the params and the rate. It is DOM-free; the app's services (notes store, write-back, network,
// editor) come in through `BrokerDeps`, so unit tests drive it with in-memory ones.
//
// - Reads come from one shared snapshot service: the notes are read once per vault revision, plugins page through a
//   snapshot pinned at one revision, and subscribers get deltas between snapshots.
// - Writes go through `writeBack` (flush, read with rev, plan, save with the rev read, one retry); the plan step is
//   `applyItemOps`, so a changed line is `stale` and nothing outside the touched lines or keys is rewritten.
// - Everything a plugin returns or asks for is size-checked; the connection caps whole messages at 4 MiB, and snapshot
//   pages are cut to fit under that.
import {
  applyItemOps,
  buildSnapshot,
  emptyGroupsOf,
  sha256,
  snapshotDelta,
  snapshotPage,
  toHex,
  utf8Bytes,
  type NotesSnapshot,
  type NotesSnapshotDelta,
  type SnapshotNoteInput,
} from "@postapad/core";
import {
  appendToText,
  normalizeUserOrigin,
  appendBodyLength,
  appendHasFrontmatter,
  appendWritten,
  estimateSize,
  MAX_MESSAGE_BYTES,
  originOf,
  RpcFailure,
  socketOrigin,
  SOCKET_MAX_MESSAGE,
  SOCKET_MAX_OPEN,
  SOCKET_MAX_QUEUE,
  utf8Length,
  type AppendResult,
  type ApplyResult,
  type HostEvents,
  type ItemOp,
  type JsonValue,
  type LocalizedString,
  type NetRequest,
  type NetResponse,
  type NewNote,
  type NewNoteBody,
  type Permission,
  type PluginManifest,
  type PluginToHost,
  type SnapshotPage,
} from "@postapad/plugin-api";
import { NetGateError } from "../net/plugin-net-frame";
import { writeBack, type WriteDeps, type WriteResult } from "../views/writeback";
import type { KeyedCalls, KeyedOps } from "./keyed";
import type { PluginStorage } from "./storage";

// ---------------------------------------------------------------------------------------------
// Shared snapshot service

/** The notes of the vault as the service reads them. */
export interface VaultSource {
  /** The readable notes now (not trashed): id, group path, storage revision. No text. */
  list(): { id: string; group: string; rev: string }[];
  getText(id: string): Promise<{ text: string; rev: string }>;
  /** The vault's defined label names. */
  labelNames(): string[];
  /** Every group path of the vault (empty ones included). Omitted: no group is known beyond the notes' own. */
  groups?(): Promise<readonly string[]>;
  /** Resolves once the vault's notes are listed (omitted: always ready). */
  ready?(): Promise<void>;
  /** Something about the notes changed (called often; the service coalesces). */
  subscribe(fn: () => void): () => void;
}

/** A revision string for the vault as a whole: changes when any note's revision or the label set changes. */
export function vaultRevision(
  notes: readonly { id: string; rev: string }[],
  labels: readonly string[],
  groups: readonly string[] = [],
): string {
  const rows = notes.map((n) => `${n.id}:${n.rev}`).sort();
  const text = `${rows.join("\n")}\n--\n${labels.join("\n")}${groups.length ? `\n--\n${groups.join("\n")}` : ""}`;
  return toHex(sha256(utf8Bytes(text))).slice(0, 24);
}

export class SnapshotService {
  private cached: NotesSnapshot | null = null;
  private building: { rev: string; promise: Promise<NotesSnapshot> } | null = null;
  private readonly texts = new Map<string, { rev: string; text: string }>();

  constructor(private readonly source: VaultSource) {}

  /** The snapshot of the vault now (built once per vault revision). */
  async current(): Promise<NotesSnapshot> {
    await this.source.ready?.();
    const list = this.source.list();
    const labels = this.source.labelNames();
    const groups = (await this.source.groups?.()) ?? [];
    const rev = vaultRevision(list, labels, emptyGroupsOf(groups, list));
    if (this.cached?.rev === rev) return this.cached;
    if (this.building?.rev === rev) return this.building.promise;
    const promise = this.build(rev, list, labels, groups).then((s) => {
      this.cached = s;
      if (this.building?.promise === promise) this.building = null;
      return s;
    });
    promise.catch(() => {
      if (this.building?.promise === promise) this.building = null;
    });
    this.building = { rev, promise };
    return promise;
  }

  private async build(
    rev: string,
    list: readonly { id: string; group: string; rev: string }[],
    labels: readonly string[],
    groups: readonly string[],
  ): Promise<NotesSnapshot> {
    const inputs: SnapshotNoteInput[] = [];
    const live = new Set<string>();
    const CHUNK = 40;
    for (let i = 0; i < list.length; i += CHUNK) {
      const slice = list.slice(i, i + CHUNK);
      const got = await Promise.all(
        slice.map(async (n) => {
          live.add(n.id);
          const hit = this.texts.get(n.id);
          if (hit?.rev === n.rev) return { n, text: hit.text, rev: n.rev };
          try {
            const r = await this.source.getText(n.id);
            this.texts.set(n.id, { rev: r.rev, text: r.text });
            return { n, text: r.text, rev: r.rev };
          } catch {
            return null; // gone or unreadable: left out of this snapshot
          }
        }),
      );
      for (const g of got) {
        if (g) inputs.push({ id: g.n.id, text: g.text, group: g.n.group, rev: g.rev });
      }
    }
    for (const id of this.texts.keys()) if (!live.has(id)) this.texts.delete(id);
    // "Empty" means no readable note, as PLUGINS.md says: a group whose notes were all left out above counts as empty.
    return { ...buildSnapshot(rev, inputs, labels), emptyGroups: emptyGroupsOf(groups, inputs) };
  }
}

// ---------------------------------------------------------------------------------------------
// Dependencies

export interface PluginIdentity {
  manifest: PluginManifest;
  permissions: ReadonlySet<Permission>;
  net: ReadonlySet<string>;
}

export interface EditorActivity {
  state(): { typing: boolean; noteId: string | null };
  subscribe(fn: (state: { typing: boolean; noteId: string | null }) => void): () => void;
}

/** What the broker needs of a WebSocket (the browser's, or a test's). */
export interface SocketLike {
  readonly protocol: string;
  binaryType: string;
  onopen: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: ((e: { code: number; reason: string; wasClean: boolean }) => void) | null;
  onerror: (() => void) | null;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

/** `notes.create` with a target group, as the app carries it out. */
export interface TargetedCreate {
  /** Group path, or null for the vault root. */
  group: string | null;
  createGroup: boolean;
  notes: readonly NewNoteBody[];
  /** One new note id per note (chosen before the write, so an interrupted call can be checked and repeated). */
  ids: readonly string[];
}

export interface BrokerDeps {
  vault: VaultSource;
  /** Flush, read with rev, save with the expected rev (`writeBack`'s dependencies). */
  write: WriteDeps;
  /** The resolve time to stamp when a checkbox is checked or a label resolved; null for state only. */
  stamp(): string | null;
  storage: PluginStorage;
  /** Creates notes in a new group through the app's import plan. */
  createNotes(
    plugin: PluginManifest,
    notes: readonly NewNote[],
  ): Promise<{ group: string; ids: string[] }>;
  /**
   * Creates notes in a target group: an existing one, or the vault root. A new group only after the app's own dialog
   * (`RpcFailure` `declined` when refused, `not-found` when `createGroup` is off, `invalid` for a bad path).
   */
  createNotesIn(
    plugin: PluginManifest,
    request: TargetedCreate,
  ): Promise<{ group: string | null; ids: string[] }>;
  /** A new note id. */
  newId(): string;
  /** The origins users chose for plugins (kept per device). */
  userOrigins: {
    get(pluginId: string, slot: string): Promise<string | null>;
    set(pluginId: string, slot: string, origin: string): Promise<void>;
  };
  /**
   * A browser tab: a chosen origin is stored but never widens the network policy while the page runs; it applies after
   * a reload. `net.requestOrigin` then answers `unavailable` once the origin is stored. Off on the desktop app.
   */
  originsApplyOnReload?: boolean;
  /** The app's own dialog for `net.requestOrigin`; true when the user allows the origin. */
  confirmOrigin(request: {
    plugin: PluginManifest;
    slot: { id: string; label: string | LocalizedString };
    origin: string;
    replaces: string | null;
  }): Promise<boolean>;
  /** Idempotency keys of note writes. */
  keyed: KeyedCalls;
  /**
   * Appends to a note that is open in the editor, as one undo step of the editor. Resolves null when the note is not
   * open there (the broker then saves it through the guarded save path).
   */
  appendInEditor?(
    noteId: string,
    add: (old: string) => string,
    /** Called with the text before and after, before anything is changed (the keyed call records what it will write). */
    beforeApply: (old: string, next: string) => Promise<void>,
  ): Promise<{ status: "ok" | "read-only" | "failed"; rev?: string } | null>;
  /**
   * Opens a WebSocket (`net.socket`) through the network gate. Without it `net.socket.open` answers `unavailable`. A
   * `NetGateError` becomes the matching failure.
   */
  openSocket?(url: string, protocols: readonly string[]): SocketLike | Promise<SocketLike>;
  /** Waits one task so that other work can run (the socket queue's pacing); tests pass their own. */
  yieldTask?(): Promise<void>;
  /** Opens a note in the app, at a 0-based line of its body when given. */
  openNote(id: string, line: number | null): void | Promise<void>;
  /** Opens Settings > Plugins at the plugin's own settings page (`settings.open`). Without it the call answers `unavailable`. */
  openSettings?(pluginId: string): void | Promise<void>;
  editor?: EditorActivity;
  ai?(
    plugin: PluginManifest,
    job: PluginToHost["ai.submit"]["params"],
  ): Promise<"accepted" | "rejected" | "cancelled">;
  ledger?: {
    head(): Promise<{ seq: number; hash: string } | null>;
    /** Absent while the app cannot record anchors: `ledger.anchor` then answers `unavailable`. */
    anchor?(plugin: PluginManifest, a: PluginToHost["ledger.anchor"]["params"]): Promise<void>;
  };
  /**
   * `fetch` for brokered requests, through the network gate, which reads the body (at most `maxBytes`) and answers with
   * a whole response. Without it `net.fetch` answers `unavailable`. A `NetGateError` becomes the matching failure.
   */
  fetch?(url: string, init: RequestInit, maxBytes: number): Promise<Response>;
  /** Resolves when a network frame that admits the (just granted) origin is ready; rejects with a `NetGateError`. */
  netReady?(origin: string): Promise<void>;
  /** The plugin lost the right to reach the origin: requests in flight to it end (the app checks no other plugin holds it). */
  netRevoked?(origin: string): void;
  /** Delay before a burst of vault changes is turned into one delta (ms). */
  debounceMs?: number;
  /** Timer (tests). */
  setTimer?: (fn: () => void, ms: number) => () => void;
  /** Outcome of `items.apply` for the pane's status line. */
  onWrite?(plugin: PluginManifest, result: WriteResult): void;
}

export const NET_TIMEOUT_MS = 20_000;
export const NET_MAX_BODY = MAX_MESSAGE_BYTES - 256 * 1024;
const SNAPSHOT_TARGET_BYTES = MAX_MESSAGE_BYTES - 512 * 1024;

const defaultTimer = (fn: () => void, ms: number): (() => void) => {
  const t = setTimeout(fn, ms);
  return () => {
    clearTimeout(t);
  };
};

type Emit = <E extends keyof HostEvents>(event: E, data: HostEvents[E]) => boolean;

/** What `Broker.session` returns: the `handle` for the connection and the hooks of its lifetime. */
export interface BrokerSession {
  handle(method: Exclude<keyof PluginToHost, "plugin.hello">, params: unknown): Promise<unknown>;
  /** Connects the session to its connection's event channel (call once, right after the frame is created). */
  attach(emit: Emit): void;
  /** The connection ended: subscriptions are dropped. */
  dispose(): void;
}

export class Broker {
  readonly snapshots: SnapshotService;
  /** Open sockets per plugin id, over all of its frames. */
  readonly openSockets = new Map<string, number>();
  /** Plugin id + slot of the origin questions the user declined: not asked again until the user acts (Settings, turning the plugin off and on) or the app restarts. A plugin restart does not clear it. */
  readonly declined = new Set<string>();

  constructor(private readonly deps: BrokerDeps) {
    this.snapshots = new SnapshotService(deps.vault);
  }

  private readonly sessions = new Set<Session>();

  session(plugin: PluginIdentity): BrokerSession {
    // A new session (a restarted plugin, another frame) keeps the declines: only the user's own acts clear them.
    const s = new Session(this.deps, this.snapshots, plugin, this.openSockets, this.declined, (x) =>
      this.sessions.delete(x),
    );
    this.sessions.add(s);
    return s;
  }

  /** The user acted on the plugin's origin (all slots, or one): the plugin may ask again. */
  forgetDeclined(pluginId: string, slot?: string): void {
    for (const k of [...this.declined]) {
      if (slot === undefined ? k.startsWith(`${pluginId}\0`) : k === `${pluginId}\0${slot}`) {
        this.declined.delete(k);
      }
    }
  }

  /** The plugin may no longer reach `origin`: its open sockets to it close now. */
  revokeOrigin(pluginId: string, origin: string): void {
    for (const s of [...this.sessions]) s.closeSocketsTo(pluginId, origin);
    this.deps.netRevoked?.(origin);
  }
}

class Session implements BrokerSession {
  private emit: Emit | null = null;
  /** Snapshot the plugin pages through (pinned by its first `notes.snapshot` call). */
  private pinned: NotesSnapshot | null = null;
  /** Snapshot the plugin last got (page or delta): the base of the next delta. */
  private sent: NotesSnapshot | null = null;
  private offVault: (() => void) | null = null;
  private cancelTimer: (() => void) | null = null;
  private offEditor: (() => void) | null = null;
  private disposed = false;
  private sending = false;
  private again = false;

  constructor(
    private readonly deps: BrokerDeps,
    private readonly snapshots: SnapshotService,
    private readonly plugin: PluginIdentity,
    private readonly openSockets: Map<string, number>,
    private readonly declined: Set<string>,
    private readonly onDispose: (s: Session) => void,
  ) {}

  private readonly sockets = new Map<number, BrokeredSocket>();
  /** Fetches of this frame in flight, so a revoke can end the ones to its origin. */
  private readonly fetches = new Set<{
    origin: string;
    controller: AbortController;
    revoked: boolean;
  }>();
  private socketSeq = 0;

  attach(emit: Emit): void {
    this.emit = emit;
  }

  dispose(): void {
    this.disposed = true;
    this.onDispose(this);
    this.offVault?.();
    this.offVault = null;
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.offEditor?.();
    this.offEditor = null;
    this.pinned = null;
    this.sent = null;
    for (const sock of [...this.sockets.values()]) this.endSocket(sock, 1001, "going away");
  }

  async handle(
    method: Exclude<keyof PluginToHost, "plugin.hello">,
    params: unknown,
  ): Promise<unknown> {
    const p = params as Record<string, unknown>;
    const id = this.plugin.manifest.id;
    switch (method) {
      case "notes.snapshot":
        return this.snapshot(params as PluginToHost["notes.snapshot"]["params"]);
      case "notes.subscribe":
        return this.subscribe();
      case "notes.unsubscribe":
        this.offVault?.();
        this.offVault = null;
        return {};
      case "notes.getText":
        return this.getText(String(p.id));
      case "notes.create":
        return this.createNotes(p as PluginToHost["notes.create"]["params"]);
      case "notes.append":
        return this.append(p as PluginToHost["notes.append"]["params"]);
      case "items.apply":
        return this.apply(p as PluginToHost["items.apply"]["params"]);
      case "storage.get":
        return { value: await this.deps.storage.getIn(scopeOf(p), id, String(p.key)) };
      case "storage.set":
        await this.deps.storage.setIn(scopeOf(p), id, String(p.key), p.value as JsonValue);
        return {};
      case "storage.delete":
        await this.deps.storage.deleteIn(scopeOf(p), id, String(p.key));
        return {};
      case "storage.list":
        return {
          keys: await this.deps.storage.listIn(
            scopeOf(p),
            id,
            (p.prefix as string | undefined) ?? "",
          ),
        };
      case "editor.subscribe":
        return this.editorSubscribe();
      case "editor.unsubscribe":
        this.offEditor?.();
        this.offEditor = null;
        return {};
      case "ai.submit": {
        if (!this.deps.ai) throw new RpcFailure("unavailable", "AI is not available");
        const job = p as PluginToHost["ai.submit"]["params"];
        return { outcome: await this.deps.ai(this.plugin.manifest, job) };
      }
      case "ledger.head": {
        if (!this.deps.ledger) return { head: null };
        return { head: await this.deps.ledger.head() };
      }
      case "ledger.anchor": {
        if (!this.deps.ledger?.anchor)
          throw new RpcFailure("unavailable", "the history ledger is off");
        const a = p as PluginToHost["ledger.anchor"]["params"];
        const head = await this.deps.ledger.head();
        if (!head) throw new RpcFailure("unavailable", "the history ledger is off");
        if (a.seq > head.seq || (a.seq === head.seq && a.hash !== head.hash)) {
          throw new RpcFailure("invalid", "not a head of this ledger");
        }
        await this.deps.ledger.anchor(this.plugin.manifest, a);
        return { recorded: true };
      }
      case "net.fetch":
        return this.netFetch(p as unknown as NetRequest);
      case "net.requestOrigin":
        return this.requestOrigin(p as PluginToHost["net.requestOrigin"]["params"]);
      case "net.userOrigin":
        return { origin: await this.deps.userOrigins.get(id, String(p.slot)) };
      case "net.socket.open":
        return this.socketOpen(p as PluginToHost["net.socket.open"]["params"]);
      case "net.socket.send":
        return this.socketSend(p as PluginToHost["net.socket.send"]["params"]);
      case "net.socket.close":
        return this.socketClose(p as PluginToHost["net.socket.close"]["params"]);
      case "settings.open": {
        if (!this.plugin.manifest.contributes.settings || !this.deps.openSettings) {
          throw new RpcFailure("unavailable", "the plugin has no settings page");
        }
        await this.deps.openSettings(id);
        return {};
      }
      case "ui.openNote":
        return this.openNote(p.id as string, typeof p.fp === "string" ? p.fp : null);
    }
    throw new RpcFailure("unsupported", method);
  }

  // ---- reads

  private async snapshot(p: PluginToHost["notes.snapshot"]["params"]): Promise<SnapshotPage> {
    let snap: NotesSnapshot;
    if (p.cursor === undefined) {
      snap = await this.snapshots.current();
      this.pinned = snap;
    } else {
      if (!this.pinned) throw new RpcFailure("not-found", "unknown or expired cursor");
      snap = this.pinned;
    }
    let limit = p.limit ?? 5000;
    for (;;) {
      const page = snapshotPage(snap, p.cursor ?? null, limit);
      if (!page) throw new RpcFailure("not-found", "unknown or expired cursor");
      // Whole pages that would not fit in a message are cut in half until they do (a page always has a note).
      if (
        page.notes.length > 1 &&
        estimateSize(page, SNAPSHOT_TARGET_BYTES + 1) > SNAPSHOT_TARGET_BYTES
      ) {
        limit = Math.max(1, Math.floor(page.notes.length / 2));
        continue;
      }
      if (page.cursor === null) this.pinned = null;
      return page as unknown as SnapshotPage;
    }
  }

  private async subscribe(): Promise<{ rev: string }> {
    const snap = await this.snapshots.current();
    this.sent = snap;
    this.offVault ??= this.deps.vault.subscribe(() => {
      this.schedule();
    });
    return { rev: snap.rev };
  }

  private schedule(): void {
    if (this.disposed || this.cancelTimer) return;
    const timer = this.deps.setTimer ?? defaultTimer;
    this.cancelTimer = timer(() => {
      this.cancelTimer = null;
      void this.pump();
    }, this.deps.debounceMs ?? 250);
  }

  private async pump(): Promise<void> {
    if (this.sending) {
      this.again = true;
      return;
    }
    this.sending = true;
    try {
      do {
        await this.sendDelta();
      } while (this.takeAgain());
    } catch {
      // A failed read leaves the old base; the next change tries again.
    } finally {
      this.sending = false;
    }
  }

  private takeAgain(): boolean {
    const again = this.again;
    this.again = false;
    return again;
  }

  private isClosed(): boolean {
    return this.disposed;
  }

  private async sendDelta(): Promise<void> {
    const base = this.sent;
    if (this.isClosed() || !this.offVault || !base) return;
    const now = await this.snapshots.current();
    if (this.isClosed() || now.rev === base.rev) return;
    const delta = snapshotDelta(base, now);
    const empty =
      delta.notes.length === 0 &&
      delta.removed.length === 0 &&
      delta.emptyGroups.join("\n") === base.emptyGroups.join("\n");
    // A delta too big for one message is sent in halves; one that still cannot be sent leaves the old base, so the
    // plugin sees a gap in `fromRev` and takes a new snapshot.
    if (empty || this.emitDelta(delta)) this.sent = now;
  }

  private emitDelta(delta: NotesSnapshotDelta): boolean {
    const wire = delta as unknown as HostEvents["notes.changed"];
    if (this.emit?.("notes.changed", wire)) return true;
    if (!this.emit || delta.notes.length < 2) return false;
    const half = Math.ceil(delta.notes.length / 2);
    const part = (notes: typeof delta.notes, removed: typeof delta.removed): NotesSnapshotDelta => {
      const ids = new Set(notes.map((n) => n.id));
      return {
        rev: delta.rev,
        fromRev: delta.fromRev,
        emptyGroups: delta.emptyGroups,
        notes,
        items: delta.items.filter((i) => ids.has(i.noteId)),
        links: delta.links.filter((l) => ids.has(l.from)),
        removed,
      };
    };
    return (
      this.emitDelta(part(delta.notes.slice(0, half), delta.removed)) &&
      this.emitDelta(part(delta.notes.slice(half), []))
    );
  }

  private async getText(rawId: string): Promise<{ id: string; rev: string; text: string }> {
    const id = rawId.toUpperCase();
    if (!this.deps.vault.list().some((n) => n.id === id)) throw new RpcFailure("not-found", id);
    try {
      await this.deps.write.flush?.(id);
      const r = await this.deps.write.getText(id);
      return { id, rev: r.rev, text: r.text };
    } catch (e) {
      throw failure(e);
    }
  }

  // ---- writes

  private async apply(p: PluginToHost["items.apply"]["params"]): Promise<ApplyResult> {
    const id = p.noteId.toUpperCase();
    const known = this.deps.vault.list().some((n) => n.id === id);
    if (!known) return { status: "failed", reason: "no such note" };
    const labelSet = this.deps.vault.labelNames();
    const seen: { readRev: string | null; savedRev: string | null; outcome: ApplyResult | null } = {
      readRev: null,
      savedRev: null,
      outcome: null,
    };
    const deps: WriteDeps = {
      flush: async (nid) => {
        await this.deps.write.flush?.(nid);
      },
      getText: async (nid) => {
        const r = await this.deps.write.getText(nid);
        seen.readRev = r.rev;
        return r;
      },
      saveText: async (nid, text, expected) => {
        seen.savedRev = await this.deps.write.saveText(nid, text, expected);
        return seen.savedRev;
      },
    };
    const result = await writeBack(deps, id, (text) => {
      // The plugin's snapshot must still be the note's current revision (the fingerprints below guard each line).
      if (seen.readRev !== p.noteRev) {
        seen.outcome = { status: "conflict", reason: "the note changed since the snapshot" };
        return null;
      }
      const r = applyItemOps(text, p.ops, { noteId: id, labelSet, at: this.deps.stamp() });
      if (r.status !== "ok") {
        seen.outcome = { status: r.status, reason: r.reason };
        return null;
      }
      return r.text;
    });
    const final: ApplyResult = (() => {
      if (seen.outcome) return seen.outcome;
      if (result === "ok") return { status: "ok", rev: seen.savedRev ?? seen.readRev ?? p.noteRev };
      if (result === "stale") return { status: "stale", reason: "the note is gone or changed" };
      return { status: result };
    })();
    this.deps.onWrite?.(this.plugin.manifest, final.status);
    return final;
  }

  private async createNotes(
    p: PluginToHost["notes.create"]["params"],
  ): Promise<{ group: string | null; ids: string[]; repeated?: boolean }> {
    const plugin = this.plugin.manifest;
    if ((p as { group?: string | null }).group === undefined) {
      // The old form (a new group per call) cannot be repeated safely after a crash; the params check refuses a `key`.
      return this.deps.createNotes(plugin, p.notes as NewNote[]);
    }
    const req = p as Extract<PluginToHost["notes.create"]["params"], { group: string | null }>;
    const notes = req.notes;
    return this.run(req.key, {
      begin: () => ({ ids: notes.map(() => this.deps.newId()) }),
      write: (pending) =>
        this.deps.createNotesIn(plugin, {
          group: req.group,
          createGroup: req.createGroup === true,
          notes,
          ids: pending.ids as string[],
        }),
      recover: async (pending) => {
        await this.deps.vault.ready?.();
        const have = new Set(this.deps.vault.list().map((n) => n.id));
        const ids = pending.ids as string[];
        return ids.every((i) => have.has(i)) ? { group: req.group, ids } : null;
      },
    });
  }

  private async append(p: PluginToHost["notes.append"]["params"]): Promise<AppendResult> {
    const id = p.noteId.toUpperCase();
    if (!this.deps.vault.list().some((n) => n.id === id)) throw new RpcFailure("not-found", id);
    const add = (old: string): string => appendToText(old, p.text);
    const read = async (): Promise<{ text: string; rev: string }> => {
      await this.deps.write.flush?.(id);
      return this.deps.write.getText(id);
    };
    return this.run<AppendResult>(
      p.key,
      {
        begin: async () => {
          try {
            const old = (await read()).text;
            return {
              before: appendBodyLength(old),
              open: !appendHasFrontmatter(old),
              tail: add(old).slice(old.length),
            };
          } catch (e) {
            throw failure(e);
          }
        },
        write: async (pending, commit) => {
          try {
            // What is about to be written is recorded first: the note may have changed since `begin`.
            const plan = (old: string, next: string): Promise<void> =>
              commit({
                before: appendBodyLength(old),
                open: !appendHasFrontmatter(old),
                tail: next.slice(old.length),
              });
            const viaEditor = await this.deps.appendInEditor?.(id, add, plan);
            if (viaEditor) return viaEditor;
            let rev = "";
            let seen = "";
            const result = await writeBack(
              {
                flush: (nid) => this.deps.write.flush?.(nid) ?? Promise.resolve(),
                getText: async (nid) => {
                  const r = await this.deps.write.getText(nid);
                  seen = r.text;
                  return r;
                },
                saveText: async (nid, text, expected) => {
                  await plan(seen, text);
                  rev = await this.deps.write.saveText(nid, text, expected);
                  return rev;
                },
              },
              id,
              add,
            );
            if (result === "ok") return { status: "ok", rev };
            if (result === "stale") throw new RpcFailure("not-found", id);
            if (result === "read-only") return { status: "read-only" };
            return {
              status: "failed",
              reason: result === "conflict" ? "the note kept changing" : "save failed",
            };
          } catch (e) {
            throw failure(e);
          }
        },
        recover: async (pending) => {
          try {
            const now = await read();
            return appendWritten(
              now.text,
              pending.before as number,
              pending.tail as string,
              typeof pending.open === "boolean" ? !pending.open : undefined,
            )
              ? { status: "ok", rev: now.rev }
              : null;
          } catch {
            return null;
          }
        },
      },
      (r) => r.status === "ok",
    );
  }

  private run<T extends object>(
    key: string | undefined,
    ops: KeyedOps<T>,
    remember?: (result: T) => boolean,
  ): Promise<T & { repeated?: true }> {
    return this.deps.keyed.run(this.plugin.manifest.id, key, ops, remember);
  }

  // ---- user-chosen origins

  private async requestOrigin(
    p: PluginToHost["net.requestOrigin"]["params"],
  ): Promise<{ origin: string }> {
    const manifest = this.plugin.manifest;
    const slot = manifest.netUser.find((x) => x.id === p.slot);
    if (!slot) throw new RpcFailure("invalid", "no such slot");
    const origin = normalizeUserOrigin(p.origin);
    if (!origin) throw new RpcFailure("invalid", "origin is not acceptable");
    const current = await this.deps.userOrigins.get(manifest.id, slot.id);
    if (current === origin && this.deps.originsApplyOnReload) {
      if (this.plugin.net.has(origin)) return { origin };
      throw new RpcFailure("unavailable", "reload to apply");
    }
    if (current === origin) {
      // Stored already (another tab may have granted it): this frame's plugin gets it now, and the network is ready.
      (this.plugin.net as Set<string>).add(origin);
      await this.netReady(origin);
      return { origin };
    }
    const declinedKey = `${manifest.id}\0${slot.id}`;
    // After a decline the dialog stays closed until the user acts (settings, enabling) or the app restarts.
    if (this.declined.has(declinedKey))
      throw new RpcFailure("declined", "the user declined the origin");
    // Only the app's own dialog can allow it: the plugin never answers for the user.
    const ok = await this.deps.confirmOrigin({ plugin: manifest, slot, origin, replaces: current });
    if (!ok) {
      this.declined.add(declinedKey);
      throw new RpcFailure("declined", "the user declined the origin");
    }
    await this.deps.userOrigins.set(manifest.id, slot.id, origin);
    // A browser tab never widens plugin network access while the page runs: the stored origin applies after a reload.
    if (this.deps.originsApplyOnReload) throw new RpcFailure("unavailable", "reload to apply");
    // Live: the origin is granted to this plugin's calls at once, and the answer waits until the network is ready for it.
    const net = this.plugin.net as Set<string>;
    if (current !== null && !(await this.held(current, slot.id))) {
      net.delete(current);
      this.closeSocketsTo(manifest.id, current);
      this.deps.netRevoked?.(current);
    }
    net.add(origin);
    await this.netReady(origin);
    return { origin };
  }

  /** Waits for the network gate to be ready for a granted origin. */
  private async netReady(origin: string): Promise<void> {
    if (!this.deps.netReady) return;
    try {
      await this.deps.netReady(origin);
    } catch (e) {
      throw gateFailure(e);
    }
  }

  /** Whether the manifest or another slot of this plugin still holds `origin`. */
  private async held(origin: string, exceptSlot: string): Promise<boolean> {
    const manifest = this.plugin.manifest;
    if (manifest.net.includes(origin)) return true;
    for (const other of manifest.netUser) {
      if (
        other.id !== exceptSlot &&
        (await this.deps.userOrigins.get(manifest.id, other.id)) === origin
      )
        return true;
    }
    return false;
  }

  /** Closes this frame's sockets to `origin` (the plugin lost the right to reach it). */
  closeSocketsTo(pluginId: string, origin: string): void {
    if (pluginId !== this.plugin.manifest.id) return;
    // Fetches of this frame still waiting for the origin end too (their response is never delivered).
    for (const f of [...this.fetches]) {
      if (f.origin === origin) {
        f.revoked = true;
        f.controller.abort();
      }
    }
    for (const s of [...this.sockets.values()]) {
      if (s.origin === origin) this.endSocket(s, 1001, "origin removed");
    }
  }

  // ---- sockets

  private async socketOpen(
    p: PluginToHost["net.socket.open"]["params"],
  ): Promise<{ socket: number }> {
    const origin = socketOrigin(p.url);
    if (!origin || !this.plugin.net.has(origin))
      throw new RpcFailure("invalid", "origin not granted");
    if (!this.deps.openSocket) throw new RpcFailure("unavailable", "no network");
    const pluginId = this.plugin.manifest.id;
    if ((this.openSockets.get(pluginId) ?? 0) >= SOCKET_MAX_OPEN) {
      throw new RpcFailure("rate-limited", "too many open sockets");
    }
    // The slot is taken before the open may wait (for the desktop shell's declaration), so a burst cannot pass the cap.
    this.openSockets.set(pluginId, (this.openSockets.get(pluginId) ?? 0) + 1);
    const release = (): void => {
      const left = (this.openSockets.get(pluginId) ?? 1) - 1;
      if (left > 0) this.openSockets.set(pluginId, left);
      else this.openSockets.delete(pluginId);
    };
    let ws: SocketLike;
    try {
      ws = await this.deps.openSocket(p.url, p.protocols ?? []);
    } catch (e) {
      release();
      if (e instanceof NetGateError) throw gateFailure(e);
      throw new RpcFailure("failed", "the socket could not be opened");
    }
    if (this.disposed) {
      closeReal(ws, "going away");
      release();
      throw new RpcFailure("closed", "the frame went away");
    }
    // The open waited (declaration, frame load): the origin may have been revoked meanwhile, before this socket was
    // registered for `closeSocketsTo` to find.
    if (!this.plugin.net.has(origin)) {
      closeReal(ws, "origin removed");
      release();
      throw new RpcFailure("permission", "origin not granted");
    }
    ws.binaryType = "arraybuffer";
    const sock: BrokeredSocket = {
      id: ++this.socketSeq,
      ws,
      queue: [],
      pumping: false,
      closed: false,
      origin,
      release,
    };
    this.sockets.set(sock.id, sock);
    ws.onopen = () => {
      this.emit?.("net.socket.opened", { socket: sock.id, protocol: ws.protocol });
    };
    ws.onmessage = (e) => {
      this.socketIncoming(sock, e.data);
    };
    ws.onerror = () => undefined; // the close event that follows carries the outcome
    ws.onclose = (e) => {
      this.finishSocket(sock, e.code, e.reason, e.wasClean);
    };
    return { socket: sock.id };
  }

  private liveSocket(id: number): BrokeredSocket {
    const s = this.sockets.get(id);
    if (!s || s.closed) throw new RpcFailure("not-found", "no such socket");
    return s;
  }

  private socketSend(p: PluginToHost["net.socket.send"]["params"]): Record<string, never> {
    const s = this.liveSocket(p.socket);
    try {
      s.ws.send(p.data);
    } catch {
      throw new RpcFailure("failed", "the socket is not open");
    }
    return {};
  }

  private socketClose(p: PluginToHost["net.socket.close"]["params"]): Record<string, never> {
    const s = this.liveSocket(p.socket);
    try {
      s.ws.close(p.code ?? 1000, p.reason ?? "");
    } catch {
      throw new RpcFailure("invalid", "the close code or reason is not accepted");
    }
    return {};
  }

  /**
   * An incoming message goes into the socket's queue; one task at a time drains it to the frame, so a server that
   * floods cannot fill the frame's port: past 256 queued messages the socket is closed with 1008, and a message over
   * 1 MiB closes it with 1009. The order is the queue's, never a timer's.
   */
  private socketIncoming(s: BrokeredSocket, raw: unknown): void {
    if (s.closed) return;
    let data: string | Uint8Array;
    if (typeof raw === "string") data = raw;
    else if (raw instanceof ArrayBuffer) data = new Uint8Array(raw);
    else return; // a Blob cannot arrive: binaryType is "arraybuffer"
    const size = typeof data === "string" ? utf8Length(data) : data.byteLength;
    if (size > SOCKET_MAX_MESSAGE) {
      this.endSocket(s, 1009, "message too big");
      return;
    }
    if (s.queue.length >= SOCKET_MAX_QUEUE) {
      this.endSocket(s, 1008, "too many messages");
      return;
    }
    s.queue.push(data);
    void this.pumpSocket(s);
  }

  private async pumpSocket(s: BrokeredSocket): Promise<void> {
    if (s.pumping) return;
    s.pumping = true;
    try {
      while (s.queue.length > 0 && !s.closed) {
        const data = s.queue.shift()!;
        this.emit?.("net.socket.message", { socket: s.id, data });
        await (this.deps.yieldTask ?? yieldTask)();
      }
    } finally {
      s.pumping = false;
    }
  }

  /** The app ends a socket: the close is told to the frame by the socket's own close event. */
  private endSocket(s: BrokeredSocket, code: number, reason: string): void {
    if (s.closed) return;
    s.queue.length = 0;
    // A browser accepts only 1000 and 3000-4999 here, so the real socket gets 1000; the frame is told the reason code
    // (1001, 1008, 1009) that the spec names.
    closeReal(s.ws, reason);
    // The frame hears of it at once and not only when the browser has finished the closing handshake.
    this.finishSocket(s, code, reason, false);
  }

  private finishSocket(s: BrokeredSocket, code: number, reason: string, clean: boolean): void {
    if (s.closed) return;
    s.closed = true;
    s.queue.length = 0;
    s.ws.onopen = s.ws.onmessage = s.ws.onclose = s.ws.onerror = null;
    this.sockets.delete(s.id);
    s.release();
    this.emit?.("net.socket.closed", { socket: s.id, code, reason, clean });
  }

  // ---- editor, ui, network

  private editorSubscribe(): { typing: boolean; noteId: string | null } {
    const editor = this.deps.editor;
    if (!editor) return { typing: false, noteId: null };
    this.offEditor?.();
    let last = editor.state();
    this.offEditor = editor.subscribe((s) => {
      if (s.typing !== last.typing) this.emit?.("editor.activity", { typing: s.typing });
      if (s.noteId !== last.noteId) this.emit?.("editor.note", { noteId: s.noteId });
      last = s;
    });
    return last;
  }

  private async openNote(rawId: string, fp: string | null): Promise<Record<string, never>> {
    const id = rawId.toUpperCase();
    if (!this.deps.vault.list().some((n) => n.id === id)) throw new RpcFailure("not-found", id);
    let line: number | null = null;
    if (fp !== null) {
      // The item's line comes from the current snapshot (fingerprints are opaque to the plugin and to this code).
      // It is a line of the note body, which is what the editor's reveal request counts.
      const snap = await this.snapshots.current();
      line = snap.items.find((i) => i.noteId === id && i.fp === fp)?.line ?? null;
    }
    await this.deps.openNote(id, line);
    return {};
  }

  private async netFetch(req: NetRequest): Promise<NetResponse> {
    const origin = originOf(req.url);
    if (!origin || !this.plugin.net.has(origin)) {
      throw new RpcFailure("permission", "origin not granted");
    }
    if (!this.deps.fetch) throw new RpcFailure("unavailable", "no network");
    const method = req.method ?? "GET";
    const controller = new AbortController();
    const inflight = { origin, controller, revoked: false };
    this.fetches.add(inflight);
    const timer = setTimeout(() => {
      controller.abort();
    }, NET_TIMEOUT_MS);
    try {
      const body =
        req.body === undefined || method === "GET" || method === "HEAD"
          ? undefined
          : typeof req.body === "string"
            ? req.body
            : req.body.slice();
      const res = await this.deps.fetch(
        req.url,
        {
          method,
          headers: req.headers ?? {},
          ...(body !== undefined ? { body } : {}),
          credentials: "omit",
          cache: "no-store",
          // "error": a redirect is never followed, so a request (and its body) is never sent to a hop whose origin was
          // not checked. A browser hides the target of a manual redirect, so the hop cannot be checked in between.
          redirect: "error",
          referrerPolicy: "no-referrer",
          signal: controller.signal,
        },
        NET_MAX_BODY,
      );
      // The origin was revoked while the request was out (a gate that cannot abort it, or a late answer): drop it.
      if (inflight.revoked || !this.plugin.net.has(origin)) {
        void res.body?.cancel();
        throw new RpcFailure("permission", "origin not granted");
      }
      // Defence in depth: a response that still came from another origin is refused.
      if (res.url && originOf(res.url) !== origin) {
        void res.body?.cancel();
        throw new RpcFailure("failed", "redirected to another origin");
      }
      // The gate has read the body already (capped at NET_MAX_BODY) and made it a whole response of this realm.
      const bytes = new Uint8Array(await res.arrayBuffer());
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        if (!/^set-cookie2?$/i.test(k)) headers[k] = v;
      });
      return { status: res.status, headers, body: bytes };
    } catch (e) {
      if (e instanceof RpcFailure) throw e;
      if (inflight.revoked) throw new RpcFailure("permission", "origin not granted");
      if (e instanceof NetGateError) throw gateFailure(e);
      throw new RpcFailure("failed", controller.signal.aborted ? "timeout" : "network error");
    } finally {
      clearTimeout(timer);
      this.fetches.delete(inflight);
    }
  }
}

interface BrokeredSocket {
  id: number;
  ws: SocketLike;
  queue: (string | Uint8Array)[];
  pumping: boolean;
  closed: boolean;
  /** The granted origin the socket connects to. */
  origin: string;
  /** Gives the plugin's socket slot back. */
  release(): void;
}

/** Closes a real socket with a code a browser accepts. */
function closeReal(ws: SocketLike, reason: string): void {
  try {
    ws.close(1000, reason.slice(0, 100));
  } catch {
    /* already closing */
  }
}

const scopeOf = (p: Record<string, unknown>): "vault" | "device" | undefined =>
  p.scope === "device" ? "device" : p.scope === "vault" ? "vault" : undefined;

/** Lets other work run: one message-channel round trip (no timer clamping, no ordering by time). */
function yieldTask(): Promise<void> {
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      ch.port1.close();
      resolve();
    };
    ch.port2.postMessage(0);
  });
}

/** A refusal of the network gate as the failure the plugin sees. */
function gateFailure(e: unknown): RpcFailure {
  if (e instanceof NetGateError) {
    return new RpcFailure(e.code, e.code === "unavailable" ? "no network" : e.message);
  }
  return new RpcFailure("failed", "network error");
}

/** An unexpected error as an RPC error (the message is for logs only). */
function failure(e: unknown): RpcFailure {
  if (e instanceof RpcFailure) return e;
  return new RpcFailure("failed", e instanceof Error ? e.message.slice(0, 200) : "failed");
}

export type { ItemOp };
