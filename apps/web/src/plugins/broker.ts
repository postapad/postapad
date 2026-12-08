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
  estimateSize,
  MAX_MESSAGE_BYTES,
  originOf,
  RpcFailure,
  type ApplyResult,
  type HostEvents,
  type ItemOp,
  type JsonValue,
  type NetRequest,
  type NetResponse,
  type NewNote,
  type Permission,
  type PluginManifest,
  type PluginToHost,
  type SnapshotPage,
} from "@postapad/plugin-api";
import { writeBack, type WriteDeps, type WriteResult } from "../views/writeback";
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
  /** Resolves once the vault's notes are listed (omitted: always ready). */
  ready?(): Promise<void>;
  /** Something about the notes changed (called often; the service coalesces). */
  subscribe(fn: () => void): () => void;
}

/** A revision string for the vault as a whole: changes when any note's revision or the label set changes. */
export function vaultRevision(
  notes: readonly { id: string; rev: string }[],
  labels: readonly string[],
): string {
  const rows = notes.map((n) => `${n.id}:${n.rev}`).sort();
  const text = `${rows.join("\n")}\n--\n${labels.join("\n")}`;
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
    const rev = vaultRevision(list, labels);
    if (this.cached?.rev === rev) return this.cached;
    if (this.building?.rev === rev) return this.building.promise;
    const promise = this.build(rev, list, labels).then((s) => {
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
    return buildSnapshot(rev, inputs, labels);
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
  /** Opens a note in the app, at a 0-based line of its body when given. */
  openNote(id: string, line: number | null): void | Promise<void>;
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
  /** `fetch` for brokered requests (the app's network module). Without it `net.fetch` answers `unavailable`. */
  fetch?(url: string, init: RequestInit): Promise<Response>;
  /** The origin was admitted by the connect lock at startup (a newer grant needs a reload first). */
  netActive(origin: string): boolean;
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

  constructor(private readonly deps: BrokerDeps) {
    this.snapshots = new SnapshotService(deps.vault);
  }

  session(plugin: PluginIdentity): BrokerSession {
    return new Session(this.deps, this.snapshots, plugin);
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
  ) {}

  attach(emit: Emit): void {
    this.emit = emit;
  }

  dispose(): void {
    this.disposed = true;
    this.offVault?.();
    this.offVault = null;
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.offEditor?.();
    this.offEditor = null;
    this.pinned = null;
    this.sent = null;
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
      case "notes.create": {
        const notes = p.notes as NewNote[];
        try {
          return await this.deps.createNotes(this.plugin.manifest, notes);
        } catch (e) {
          throw failure(e);
        }
      }
      case "items.apply":
        return this.apply(p as PluginToHost["items.apply"]["params"]);
      case "storage.get":
        return { value: await this.deps.storage.get(id, String(p.key)) };
      case "storage.set":
        await this.deps.storage.set(id, String(p.key), p.value as JsonValue);
        return {};
      case "storage.delete":
        await this.deps.storage.delete(id, String(p.key));
        return {};
      case "storage.list":
        return { keys: await this.deps.storage.list(id, (p.prefix as string | undefined) ?? "") };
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
    const empty = delta.notes.length === 0 && delta.removed.length === 0;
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
    // Granted but not admitted by the app's connect lock yet: it takes effect after the app reloads.
    if (!this.deps.netActive(origin)) throw new RpcFailure("unavailable", "active after reload");
    if (!this.deps.fetch) throw new RpcFailure("unavailable", "no network");
    const method = req.method ?? "GET";
    const controller = new AbortController();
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
      const res = await this.deps.fetch(req.url, {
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
      });
      // Defence in depth: a response that still came from another origin is refused.
      if (res.url && originOf(res.url) !== origin) {
        void res.body?.cancel();
        throw new RpcFailure("failed", "redirected to another origin");
      }
      const bytes = await readCapped(res, NET_MAX_BODY);
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        if (!/^set-cookie2?$/i.test(k)) headers[k] = v;
      });
      return { status: res.status, headers, body: bytes };
    } catch (e) {
      if (e instanceof RpcFailure) throw e;
      throw new RpcFailure("failed", controller.signal.aborted ? "timeout" : "network error");
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Reads a response body, failing with `too-large` past `max` bytes (the rest is not read). */
async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > max) {
    void res.body?.cancel();
    throw new RpcFailure("too-large", "response too large");
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      void reader.cancel();
      throw new RpcFailure("too-large", "response too large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** An unexpected error as an RPC error (the message is for logs only). */
function failure(e: unknown): RpcFailure {
  if (e instanceof RpcFailure) return e;
  return new RpcFailure("failed", e instanceof Error ? e.message.slice(0, 200) : "failed");
}

export type { ItemOp };
