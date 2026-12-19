// In-memory fake host for plugin unit tests (Vitest or any runner). It speaks the real protocol over an
// in-memory port pair and applies the same validation, permission and rate-limit gates as the app;
// vault semantics are simplified (items are records, not lines of Markdown).

import type {
  ApplyResult,
  Item,
  ItemOp,
  NoteLink,
  NoteSummary,
  NotesDelta,
  SnapshotPage,
} from "./data";
import { appendToText } from "./append";
import { createPortPair, PluginClient, RpcEndpoint, RpcFailure, type RpcPort } from "./endpoint";
import { validateManifest, type PluginManifest } from "./manifest";
import {
  effectivePermissions,
  normalizeUserOrigin,
  originOf,
  socketOrigin,
  type Permission,
} from "./permissions";
import {
  checkPluginEvent,
  checkPluginRequest,
  HOST_REQUEST_RESULTS,
  MAX_MESSAGE_BYTES,
  permissionList,
  PLUGIN_EVENTS,
  RateLimiter,
  SOCKET_MAX_MESSAGE,
  SOCKET_MAX_OPEN,
  SOCKET_MAX_QUEUE,
  STORAGE_QUOTA_BYTES,
  type HelloResult,
  type HostEvents,
  type HostToPlugin,
  type NetRequest,
  type NetResponse,
  type AppendResult,
  type NewNote,
  type NewNoteBody,
  type PluginToHost,
  type RpcErrorCode,
  type Surface,
  type Theme,
} from "./rpc";
import { estimateSize, utf8Length, type JsonValue } from "./util";
import { checkApiCompatibility, PLUGIN_API } from "./version";

export interface FakeItem {
  kind: Item["kind"];
  text: string;
  checked?: boolean;
  labels?: Item["labels"];
  start?: string | null;
  due?: string | null;
}

export interface FakeNote {
  id: string;
  title?: string;
  group?: string;
  text?: string;
  topics?: string[];
  labels?: string[];
  start?: string | null;
  due?: string | null;
  color?: string | null;
  shape?: string | null;
  pinned?: boolean;
  archived?: boolean;
  items?: FakeItem[];
  /** Ids of linked notes. */
  links?: string[];
  /** Other frontmatter keys set through `setNoteKeys`. */
  keys?: Record<string, unknown>;
}

export interface FakeHostOptions {
  /** A manifest object; validated like the app does (throws on errors). */
  manifest: unknown;
  /** Granted prompted permissions; default: everything the manifest asks for. */
  granted?: Permission[];
  /** Granted network origins; default: everything the manifest asks for. */
  grantedNet?: string[];
  notes?: FakeNote[];
  /** Groups that hold no note (the snapshot's `emptyGroups`). */
  emptyGroups?: string[];
  storage?: Record<string, JsonValue>;
  locale?: string;
  theme?: Theme;
  surface?: Surface;
  hostApi?: string;
  /** Answers every `items.apply` with `read-only`. */
  readOnly?: boolean;
  /** Notes per `notes.snapshot` page (default 500). */
  pageSize?: number;
  /** Clock for rate limits (ms). */
  now?: () => number;
  /** Enforce per-method rate limits (default true). */
  rateLimits?: boolean;
  /** Brokered fetch; without it `net.fetch` answers `unavailable`. */
  fetch?: (request: NetRequest) => NetResponse | Promise<NetResponse>;
  /** Outcome of `ai.submit` (default `accepted`). */
  ai?: (params: PluginToHost["ai.submit"]["params"]) => "accepted" | "rejected" | "cancelled";
  /** Ledger head; null (default) means the ledger is off. */
  ledgerHead?: { seq: number; hash: string } | null;
  storageQuota?: number;
  /** Initial contents of the device store (`scope: "device"`). */
  deviceStorage?: Record<string, JsonValue>;
  /** Quota of the device store in bytes (default 256 KiB). */
  deviceQuota?: number;
  /** Groups that exist besides the groups of the notes. */
  groups?: string[];
  /** The answer to the app's dialog for a new group (`notes.create` with `createGroup`); default: declined. */
  groupDialog?: (request: { group: string; pluginId: string }) => boolean;
  /** Scripted WebSocket servers by granted origin (`https://host`, or `http://localhost:port`). */
  sockets?: Record<string, FakeSocketServer>;
  /** Granted origins that are not active until the app reloads: `net.socket.open` answers `unavailable`. */
  inactiveNet?: string[];
  /** Origins the user already chose, by `netUser` slot id. */
  userOrigins?: Record<string, string>;
  /** The answer to the app's dialog for `net.requestOrigin`; default: declined. */
  originDialog?: (request: { slot: string; origin: string; pluginId: string }) => boolean;
}

/** The server end of one fake socket, handed to a `FakeSocketServer`. */
export interface FakeSocketConnection {
  readonly url: string;
  readonly protocols: readonly string[];
  /** Sends a message to the plugin. More than 1 MiB closes the socket with 1009. */
  send(data: string | Uint8Array): void;
  /** Closes the socket from the server side. */
  close(code?: number, reason?: string): void;
}

export interface FakeSocketServer {
  /** Returns the protocol the server picks (default: none); `false` refuses the connection (closed with 1006). */
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- a callback may return nothing
  onOpen?(conn: FakeSocketConnection): string | false | void;
  onMessage?(conn: FakeSocketConnection, data: string | Uint8Array): void;
  onClose?(conn: FakeSocketConnection, code: number, reason: string): void;
}

interface FakeSocket {
  id: number;
  origin: string;
  conn: FakeSocketConnection;
  server: FakeSocketServer;
  open: boolean;
  /** Messages sent to the plugin that its port has not delivered yet. */
  queued: number;
}

const DEVICE_QUOTA_BYTES = 256 * 1024;
const KEY_MEMORY = 1000;
const KEY_DAYS_MS = 30 * 24 * 3600 * 1000;

export interface CallRecord {
  method: string;
  params: unknown;
  /** Error code when the host refused or failed the call. */
  error?: RpcErrorCode;
}

interface NoteState {
  summary: NoteSummary;
  items: Item[];
  links: string[];
  text: string;
  keys: Record<string, unknown>;
}

const EMPTY_THEME: Theme = { scheme: "light", tokens: {} };

export class FakeHost {
  readonly manifest: PluginManifest;
  readonly permissions: ReadonlySet<Permission>;
  readonly net: ReadonlySet<string>;
  /** Every request the plugin made, in order. */
  readonly calls: CallRecord[] = [];
  /** Accepted plugin events (`keys.forward`, `plugin.error`). */
  readonly events: { event: string; data: unknown }[] = [];
  /** Plugin events the host dropped as invalid or unknown. */
  readonly rejectedEvents: { event: string; code: RpcErrorCode }[] = [];
  readonly opened: { id: string; fp?: string }[] = [];
  /** Times the plugin asked the app to open its settings page (`settings.open`, API 1.2). */
  settingsOpened = 0;
  readonly created: { group: string; notes: NewNote[] }[] = [];
  /** Notes written with `notes.create` into a target group. */
  readonly createdIn: { group: string | null; notes: NewNoteBody[]; ids: string[] }[] = [];
  /** Appends the host wrote (not the repeated keyed ones). */
  readonly appended: { noteId: string; text: string }[] = [];
  /** Groups created after the user accepted the dialog. */
  readonly groupsCreated: string[] = [];
  readonly anchors: PluginToHost["ledger.anchor"]["params"][] = [];
  readonly aiJobs: PluginToHost["ai.submit"]["params"][] = [];

  private readonly options: FakeHostOptions;
  private readonly notes = new Map<string, NoteState>();
  private readonly storage = new Map<string, JsonValue>();
  private readonly deviceStore = new Map<string, JsonValue>();
  private readonly userOrigins = new Map<string, string>();
  private readonly inactive = new Set<string>();
  private readonly keyed = new Map<string, { at: number; result: object }>();
  private readonly sockets = new Map<number, FakeSocket>();
  private socketSeq = 0;
  private readonly limiter: RateLimiter;
  private readonly snapshots = new Map<string, { page: number; pages: SnapshotPage[] }>();
  private endpoint: RpcEndpoint | null = null;
  private helloDone = false;
  private notesSubscribed = false;
  private editorSubscribed = false;
  private typing = false;
  private currentNote: string | null = null;
  private vaultRev = 1;
  private fpSeq = 0;
  private snapSeq = 0;
  private idSeq = 0;

  constructor(options: FakeHostOptions) {
    const result = validateManifest(options.manifest);
    if (!result.ok) {
      throw new Error(
        `invalid manifest: ${result.errors.map((e) => `${e.path} ${e.message}`).join("; ")}`,
      );
    }
    this.options = options;
    this.manifest = result.manifest;
    const eff = effectivePermissions(this.manifest, {
      permissions: options.granted ?? this.manifest.permissions,
      net: options.grantedNet ?? this.manifest.net,
    });
    this.permissions = eff.permissions;
    this.net = eff.net;
    this.limiter = new RateLimiter(options.now ?? Date.now);
    for (const n of options.notes ?? []) this.notes.set(n.id.toUpperCase(), this.toState(n));
    for (const [k, v] of Object.entries(options.storage ?? {})) this.storage.set(k, v);
    for (const [k, v] of Object.entries(options.deviceStorage ?? {})) this.deviceStore.set(k, v);
    for (const o of options.inactiveNet ?? []) this.inactive.add(o);
    for (const [slot, origin] of Object.entries(options.userOrigins ?? {})) {
      if (this.manifest.netUser.some((x) => x.id === slot) && this.permissions.has("net")) {
        this.userOrigins.set(slot, origin);
        (this.net as Set<string>).add(origin);
      }
    }
  }

  /** Plugin-side port of a new connection (for a custom SDK). One connection at a time. */
  connect(): RpcPort {
    this.closeSockets();
    this.endpoint?.close();
    this.helloDone = false;
    this.notesSubscribed = false;
    this.editorSubscribed = false;
    const [hostPort, pluginPort] = createPortPair();
    this.endpoint = new RpcEndpoint(hostPort, {
      request: (method, params) => this.handle(method, params),
      event: (event, data) => {
        this.onPluginEvent(event, data);
      },
    });
    return pluginPort;
  }

  /** A connected `PluginClient`; call `hello()` on it first, as a real plugin does. */
  client(): PluginClient {
    return new PluginClient(this.connect());
  }

  close(): void {
    this.closeSockets();
    this.endpoint?.close();
    this.endpoint = null;
  }

  // -- host → plugin -------------------------------------------------------------------------

  ping(): Promise<HostToPlugin["ping"]["result"]> {
    return this.requestPlugin("ping", {});
  }

  runCommand(localId: string): Promise<HostToPlugin["command.run"]["result"]> {
    if (!this.manifest.contributes.commands.some((c) => c.id === localId)) {
      return Promise.reject(new Error(`no command ${localId} in the manifest`));
    }
    return this.requestPlugin("command.run", { id: localId });
  }

  /** Runs an importer and, like the app, creates the returned notes in a new group. */
  async runImport(
    importerId: string,
    files: { name: string; bytes: Uint8Array }[],
  ): Promise<{ group: string; ids: string[]; notes: NewNote[] }> {
    if (!this.manifest.contributes.importers.some((c) => c.id === importerId)) {
      throw new Error(`no importer ${importerId} in the manifest`);
    }
    const { notes } = await this.requestPlugin("import.run", { importerId, files });
    return { ...this.createNotes(notes), notes };
  }

  runExport(exporterId: string, noteIds: string[]): Promise<HostToPlugin["export.run"]["result"]> {
    if (!this.manifest.contributes.exporters.some((c) => c.id === exporterId)) {
      return Promise.reject(new Error(`no exporter ${exporterId} in the manifest`));
    }
    const notes = noteIds.map((id) => {
      const s = this.state(id);
      return { id: s.summary.id, title: s.summary.title, text: s.text };
    });
    return this.requestPlugin("export.run", { exporterId, notes });
  }

  emit<E extends keyof HostEvents>(event: E, data: HostEvents[E]): void {
    this.endpoint?.emit(event, data);
  }

  // -- vault changes made "by the user" ------------------------------------------------------

  /** Changes a note (or creates it) and streams the delta to a subscribed plugin. */
  editNote(note: FakeNote): void {
    const id = note.id.toUpperCase();
    const prev = this.notes.get(id);
    const next = this.toState({ ...this.toFake(prev), ...note });
    next.summary.rev = prev ? bumpRev(prev.summary.rev) : next.summary.rev;
    // Lines the edit does not mention keep their fingerprints.
    if (prev && note.items === undefined) next.items = prev.items;
    this.notes.set(id, next);
    this.changed([id], []);
  }

  removeNote(id: string): void {
    this.notes.delete(id.toUpperCase());
    this.changed([], [id.toUpperCase()]);
  }

  setTyping(typing: boolean): void {
    this.typing = typing;
    if (this.editorSubscribed) this.emit("editor.activity", { typing });
  }

  setCurrentNote(noteId: string | null): void {
    this.currentNote = noteId;
    if (this.editorSubscribed) this.emit("editor.note", { noteId });
  }

  /** Current state of a note as the plugin would see it. */
  note(id: string): { summary: NoteSummary; items: Item[]; keys: Record<string, unknown> } {
    const s = this.state(id);
    return { summary: s.summary, items: s.items, keys: s.keys };
  }

  storageData(): Record<string, JsonValue> {
    return Object.fromEntries(this.storage);
  }

  /** The device store (`scope: "device"`). */
  deviceData(): Record<string, JsonValue> {
    return Object.fromEntries(this.deviceStore);
  }

  /** The text of a note as the host holds it. */
  noteText(id: string): string {
    return this.state(id).text;
  }

  /** The user's origin for a slot, as the app would hold it. */
  userOrigin(slot: string): string | null {
    return this.userOrigins.get(slot) ?? null;
  }

  /** The user removed the origin of a slot (Settings > Plugins): it is revoked at once and its sockets close. */
  removeUserOrigin(slot: string): void {
    const origin = this.userOrigins.get(slot);
    if (!origin) return;
    this.userOrigins.delete(slot);
    // Another slot (or a fixed origin of the manifest) may still hold the same origin.
    if ([...this.userOrigins.values()].includes(origin) || this.manifest.net.includes(origin))
      return;
    (this.net as Set<string>).delete(origin);
    for (const s of this.sockets.values()) {
      if (s.open && s.origin === origin) this.socketEnd(s, 1001, "origin removed", false, false);
    }
  }

  /** The app reloaded: origins the user chose are admitted by the connect lock now. */
  reload(): void {
    this.inactive.clear();
  }

  /** Ids of the sockets that are open now. */
  openSockets(): number[] {
    return [...this.sockets.values()].filter((x) => x.open).map((x) => x.id);
  }

  get revision(): string {
    return `v${this.vaultRev}`;
  }

  // -- internals -------------------------------------------------------------------------------

  private async requestPlugin<M extends keyof HostToPlugin>(
    method: M,
    params: HostToPlugin[M]["params"],
  ): Promise<HostToPlugin[M]["result"]> {
    if (!this.endpoint) throw new RpcFailure("closed");
    const result = await this.endpoint.request(method, params);
    const problem = HOST_REQUEST_RESULTS[method](result);
    if (problem) throw new RpcFailure("invalid", problem);
    return result as HostToPlugin[M]["result"];
  }

  private onPluginEvent(event: string, data: unknown): void {
    const error = checkPluginEvent(event, data);
    if (error) {
      this.rejectedEvents.push({ event, code: error.code });
      return;
    }
    const spec = PLUGIN_EVENTS[event as keyof typeof PLUGIN_EVENTS];
    if (this.options.rateLimits !== false && !this.limiter.take(`event:${event}`, spec.rate)) {
      this.rejectedEvents.push({ event, code: "rate-limited" });
      return;
    }
    this.events.push({ event, data });
  }

  private async handle(method: string, params: unknown): Promise<unknown> {
    const record: CallRecord = { method, params };
    this.calls.push(record);
    try {
      return await this.dispatch(method, params);
    } catch (err) {
      record.error = err instanceof RpcFailure ? err.code : "failed";
      throw err;
    }
  }

  private dispatch(method: string, params: unknown): unknown {
    const gate = checkPluginRequest(method, params, {
      permissions: this.permissions,
      hostApi: this.options.hostApi ?? PLUGIN_API,
    });
    if (!gate.ok) throw new RpcFailure(gate.error.code, gate.error.message);
    if (this.options.rateLimits !== false && !this.limiter.take(method, gate.spec.rate)) {
      throw new RpcFailure("rate-limited", method);
    }
    if (method !== "plugin.hello" && !this.helloDone) {
      throw new RpcFailure("invalid", "call plugin.hello first");
    }
    const p = params as Record<string, unknown>;
    switch (method as keyof PluginToHost) {
      case "plugin.hello":
        return this.hello(p.api as string);
      case "notes.snapshot":
        return this.snapshot(p);
      case "notes.subscribe":
        this.notesSubscribed = true;
        return { rev: this.revision };
      case "notes.unsubscribe":
        this.notesSubscribed = false;
        return {};
      case "notes.getText": {
        const s = this.state(p.id as string);
        return { id: s.summary.id, rev: s.summary.rev, text: s.text };
      }
      case "notes.create":
        return this.createWithKey(p as PluginToHost["notes.create"]["params"]);
      case "notes.append":
        return this.appendWithKey(p as PluginToHost["notes.append"]["params"]);
      case "items.apply":
        return this.apply(p as PluginToHost["items.apply"]["params"]);
      case "storage.get":
        return { value: this.store(p).get(p.key as string) ?? null };
      case "storage.set":
        return this.storageSet(p, p.key as string, p.value as JsonValue);
      case "storage.delete":
        this.store(p).delete(p.key as string);
        return {};
      case "storage.list": {
        const prefix = (p.prefix as string | undefined) ?? "";
        return { keys: [...this.store(p).keys()].filter((k) => k.startsWith(prefix)).sort() };
      }
      case "editor.subscribe":
        this.editorSubscribed = true;
        return { typing: this.typing, noteId: this.currentNote };
      case "editor.unsubscribe":
        this.editorSubscribed = false;
        return {};
      case "ai.submit": {
        const job = p as PluginToHost["ai.submit"]["params"];
        this.aiJobs.push(job);
        return { outcome: this.options.ai?.(job) ?? "accepted" };
      }
      case "ledger.head":
        return { head: this.options.ledgerHead ?? null };
      case "ledger.anchor": {
        const head = this.options.ledgerHead;
        if (!head) throw new RpcFailure("unavailable", "the ledger is off");
        const a = p as PluginToHost["ledger.anchor"]["params"];
        if (a.seq > head.seq || (a.seq === head.seq && a.hash !== head.hash)) {
          throw new RpcFailure("invalid", "not a head of this ledger");
        }
        this.anchors.push(a);
        return { recorded: true };
      }
      case "net.fetch":
        return this.netFetch(p as unknown as NetRequest);
      case "net.requestOrigin":
        return this.requestOrigin(p as PluginToHost["net.requestOrigin"]["params"]);
      case "net.userOrigin":
        return { origin: this.userOrigins.get(p.slot as string) ?? null };
      case "net.socket.open":
        return this.socketOpen(p as PluginToHost["net.socket.open"]["params"]);
      case "net.socket.send":
        return this.socketSend(p as PluginToHost["net.socket.send"]["params"]);
      case "net.socket.close":
        return this.socketClose(p as PluginToHost["net.socket.close"]["params"]);
      case "settings.open":
        this.settingsOpened += 1;
        return {};
      case "ui.openNote":
        this.state(p.id as string);
        this.opened.push(
          p.fp === undefined ? { id: p.id as string } : { id: p.id as string, fp: p.fp as string },
        );
        return {};
    }
    throw new RpcFailure("unsupported", method);
  }

  private hello(api: string): HelloResult {
    const hostApi = this.options.hostApi ?? PLUGIN_API;
    const compat = checkApiCompatibility(api, hostApi);
    if (!compat.ok) throw new RpcFailure("unsupported", `plugin API ${api}, host ${hostApi}`);
    const manifestCompat = checkApiCompatibility(this.manifest.api, hostApi);
    if (!manifestCompat.ok)
      throw new RpcFailure("unsupported", `manifest api ${this.manifest.api}`);
    this.helloDone = true;
    const view = this.manifest.contributes.views[0];
    const slot = this.manifest.contributes.slots[0];
    const surface: Surface =
      this.options.surface ??
      (view
        ? { kind: "view", id: view.id, placement: view.placement[0]! }
        : slot
          ? { kind: "slot", id: slot.id, slot: slot.slot }
          : { kind: "background" });
    return {
      api: hostApi,
      pluginId: this.manifest.id,
      version: this.manifest.version,
      locale: this.options.locale ?? "en",
      permissions: permissionList(this.permissions),
      net: [...this.net],
      surface,
      theme: this.options.theme ?? EMPTY_THEME,
    };
  }

  private snapshot(p: PluginToHost["notes.snapshot"]["params"]): SnapshotPage {
    let entry: { page: number; pages: SnapshotPage[] } | undefined;
    if (p.cursor === undefined) {
      const size = p.limit ?? this.options.pageSize ?? 500;
      const all = [...this.notes.values()];
      const pages: SnapshotPage[] = [];
      const key = `s${++this.snapSeq}`;
      for (let i = 0; i === 0 || i < all.length; i += size) {
        const chunk = all.slice(i, i + size);
        const last = i + size >= all.length;
        pages.push({
          rev: this.revision,
          notes: chunk.map((s) => ({ ...s.summary })),
          items: chunk.flatMap((s) => s.items.map((it) => ({ ...it }))),
          links: chunk.flatMap((s) => links(s)),
          emptyGroups: [...(this.options.emptyGroups ?? [])],
          cursor: last ? null : `${key}:${pages.length + 1}`,
        });
      }
      entry = { page: 0, pages };
      this.snapshots.set(key, entry);
      const first = pages[0]!;
      if (first.cursor === null) this.snapshots.delete(key);
      return first;
    }
    const [key, index] = p.cursor.split(":");
    entry = this.snapshots.get(key ?? "");
    const page = entry?.pages[Number(index)];
    if (!entry || !page) throw new RpcFailure("not-found", "unknown or expired cursor");
    if (page.cursor === null) this.snapshots.delete(key!);
    return page;
  }

  private createNotes(notes: NewNote[]): { group: string; ids: string[] } {
    const group = `Imported/${this.manifest.id} ${this.created.length + 1}`;
    const ids = notes.map((n) => {
      const id = fakeUlid(++this.idSeq);
      this.notes.set(id, this.toState({ id, title: n.name, group, text: n.text }));
      return id;
    });
    this.created.push({ group, notes });
    this.changed(ids, []);
    return { group, ids };
  }

  private store(p: Record<string, unknown>): Map<string, JsonValue> {
    return p.scope === "device" ? this.deviceStore : this.storage;
  }

  private storageSet(
    p: Record<string, unknown>,
    key: string,
    value: JsonValue,
  ): Record<string, never> {
    const store = this.store(p);
    const quota =
      p.scope === "device"
        ? (this.options.deviceQuota ?? DEVICE_QUOTA_BYTES)
        : (this.options.storageQuota ?? STORAGE_QUOTA_BYTES);
    let used = 0;
    for (const [k, v] of store) if (k !== key) used += estimateSize(k) + estimateSize(v);
    if (used + estimateSize(key) + estimateSize(value) > quota) throw new RpcFailure("quota");
    store.set(key, value);
    return {};
  }

  // -- keyed writes ----------------------------------------------------------------------------

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** Runs `write` once per `key` (the last 1000 keys for 30 days); a repeat returns the first result. */
  private once<T extends object>(key: string | undefined, write: () => T): T & { repeated?: true } {
    if (key === undefined) return write();
    const now = this.now();
    for (const [k, v] of this.keyed) if (now - v.at > KEY_DAYS_MS) this.keyed.delete(k);
    const hit = this.keyed.get(key);
    if (hit) return { ...(hit.result as T), repeated: true };
    const result = write();
    this.keyed.set(key, { at: now, result });
    while (this.keyed.size > KEY_MEMORY) this.keyed.delete(this.keyed.keys().next().value!);
    return result;
  }

  private appendWithKey(p: PluginToHost["notes.append"]["params"]): AppendResult {
    const s = this.state(p.noteId);
    return this.once<AppendResult>(p.key, () => {
      if (this.options.readOnly) return { status: "read-only" };
      s.text = appendToText(s.text, p.text);
      s.summary.rev = bumpRev(s.summary.rev);
      this.appended.push({ noteId: s.summary.id, text: p.text });
      this.changed([s.summary.id], []);
      return { status: "ok", rev: s.summary.rev };
    });
  }

  private createWithKey(p: PluginToHost["notes.create"]["params"]): {
    group: string | null;
    ids: string[];
    repeated?: boolean;
  } {
    if ((p as { group?: string | null }).group === undefined) {
      return this.once(p.key, () => this.createNotes(p.notes as NewNote[]));
    }
    const target = p as Extract<typeof p, { group: string | null }>;
    return this.once(p.key, () =>
      this.createIn(target.group, target.notes, target.createGroup === true),
    );
  }

  private createIn(
    group: string | null,
    notes: NewNoteBody[],
    createGroup: boolean,
  ): { group: string | null; ids: string[] } {
    if (group !== null && !this.groupExists(group)) {
      if (!createGroup) throw new RpcFailure("not-found", "no such group");
      const ok = this.options.groupDialog?.({ group, pluginId: this.manifest.id }) ?? false;
      if (!ok) throw new RpcFailure("declined", "the user declined the new group");
      this.groupsCreated.push(group);
    }
    const ids = notes.map((n) => {
      const id = fakeUlid(++this.idSeq);
      const head = `---\nid: ${id}\ncreated: 2026-01-01 00:00\n${n.title === null ? "" : `title: ${JSON.stringify(n.title)}\n`}---\n`;
      this.notes.set(
        id,
        this.toState({
          id,
          ...(n.title === null ? {} : { title: n.title }),
          group: group ?? "",
          text: head + n.body,
        }),
      );
      return id;
    });
    this.createdIn.push({ group, notes, ids });
    this.changed(ids, []);
    return { group, ids };
  }

  private groupExists(path: string): boolean {
    const all = [...(this.options.groups ?? []), ...this.groupsCreated];
    for (const n of this.notes.values()) all.push(n.summary.group);
    return all.some((g) => g === path || g.startsWith(`${path}/`));
  }

  private requestOrigin(p: PluginToHost["net.requestOrigin"]["params"]): { origin: string } {
    if (!this.manifest.netUser.some((x) => x.id === p.slot))
      throw new RpcFailure("invalid", "no such slot");
    const origin = normalizeUserOrigin(p.origin);
    if (!origin) throw new RpcFailure("invalid", "origin is not acceptable");
    const old = this.userOrigins.get(p.slot);
    if (old === origin) return { origin };
    const ok = this.options.originDialog?.({ slot: p.slot, origin, pluginId: this.manifest.id });
    if (!ok) {
      throw new RpcFailure("declined", "the user declined the origin");
    }
    if (old) this.removeUserOrigin(p.slot);
    this.userOrigins.set(p.slot, origin);
    (this.net as Set<string>).add(origin);
    // The connect lock admits it at the next start, like every granted origin.
    this.inactive.add(origin);
    return { origin };
  }

  // -- sockets -----------------------------------------------------------------------------------

  private socketOpen(p: PluginToHost["net.socket.open"]["params"]): { socket: number } {
    const origin = socketOrigin(p.url);
    if (!origin || !this.net.has(origin)) throw new RpcFailure("invalid", "origin not granted");
    if (this.inactive.has(origin)) throw new RpcFailure("unavailable", "active after reload");
    const server = this.options.sockets?.[origin];
    if (!server) throw new RpcFailure("unavailable", "no network in this test");
    if (this.openSockets().length >= SOCKET_MAX_OPEN)
      throw new RpcFailure("rate-limited", "too many open sockets");
    const id = ++this.socketSeq;
    const sock: FakeSocket = {
      id,
      origin,
      server,
      open: true,
      queued: 0,
      conn: {
        url: p.url,
        protocols: p.protocols ?? [],
        send: (data) => {
          this.socketIncoming(sock, data);
        },
        close: (code = 1000, reason = "") => {
          this.socketEnd(sock, code, reason, true, true);
        },
      },
    };
    this.sockets.set(id, sock);
    // Opened (or refused) after the answer to `open`, as a real socket is.
    void Promise.resolve().then(() => {
      if (!sock.open) return;
      const chosen = server.onOpen?.(sock.conn);
      if (chosen === false) {
        this.socketEnd(sock, 1006, "", false, false);
        return;
      }
      this.emit("net.socket.opened", { socket: id, protocol: chosen ?? "" });
    });
    return { socket: id };
  }

  private liveSocket(id: number): FakeSocket {
    const s = this.sockets.get(id);
    if (!s?.open) throw new RpcFailure("not-found", "no such socket");
    return s;
  }

  private socketSend(p: PluginToHost["net.socket.send"]["params"]): Record<string, never> {
    const s = this.liveSocket(p.socket);
    s.server.onMessage?.(s.conn, p.data);
    return {};
  }

  private socketClose(p: PluginToHost["net.socket.close"]["params"]): Record<string, never> {
    const s = this.liveSocket(p.socket);
    this.socketEnd(s, p.code ?? 1000, p.reason ?? "", true, false);
    return {};
  }

  private socketIncoming(s: FakeSocket, data: string | Uint8Array): void {
    if (!s.open) return;
    const size = typeof data === "string" ? utf8Length(data) : data.byteLength;
    if (size > SOCKET_MAX_MESSAGE) {
      this.socketEnd(s, 1009, "message too big", false, true);
      return;
    }
    if (s.queued >= SOCKET_MAX_QUEUE) {
      this.socketEnd(s, 1008, "too many messages", false, true);
      return;
    }
    s.queued++;
    this.emit("net.socket.message", { socket: s.id, data });
    // The port delivers in a later microtask; the message is no longer queued once it has.
    void Promise.resolve()
      .then(() => Promise.resolve())
      .then(() => {
        s.queued--;
      });
  }

  /** Ends a socket: tells the plugin, and the server unless it ended it. */
  private socketEnd(
    s: FakeSocket,
    code: number,
    reason: string,
    clean: boolean,
    byServer: boolean,
  ): void {
    if (!s.open) return;
    s.open = false;
    if (!byServer) s.server.onClose?.(s.conn, code, reason);
    this.emit("net.socket.closed", { socket: s.id, code, reason, clean });
  }

  private closeSockets(): void {
    for (const s of this.sockets.values()) {
      if (s.open) {
        s.open = false;
        s.server.onClose?.(s.conn, 1001, "going away");
      }
    }
  }

  private async netFetch(req: NetRequest): Promise<NetResponse> {
    const origin = originOf(req.url);
    if (!origin || !this.net.has(origin)) throw new RpcFailure("permission", "origin not granted");
    if (!this.options.fetch) throw new RpcFailure("unavailable", "no network in this test");
    const res = await this.options.fetch(req);
    if (res.body.byteLength > MAX_MESSAGE_BYTES - 64 * 1024) throw new RpcFailure("too-large");
    return res;
  }

  private apply(p: PluginToHost["items.apply"]["params"]): ApplyResult {
    const current = this.notes.get(p.noteId.toUpperCase());
    if (!current) return { status: "failed", reason: "no such note" };
    if (this.options.readOnly) return { status: "read-only" };
    if (current.summary.rev !== p.noteRev) return { status: "conflict" };
    const next: NoteState = structuredCopy(current);
    for (const op of p.ops) {
      const reason = this.applyOp(next, op);
      if (reason) return { status: "stale", reason };
    }
    next.summary.rev = bumpRev(current.summary.rev);
    next.summary.labels = [...new Set(next.items.flatMap((i) => i.labels.map((l) => l.name)))];
    this.notes.set(next.summary.id, next);
    this.changed([next.summary.id], []);
    return { status: "ok", rev: next.summary.rev };
  }

  private applyOp(s: NoteState, op: ItemOp): string | null {
    const find = (fp: string) => s.items.findIndex((i) => i.fp === fp);
    const touch = (index: number, change: (item: Item) => void) => {
      const item = s.items[index]!;
      change(item);
      item.fp = this.fingerprint(s.summary.id, item.line);
    };
    switch (op.op) {
      case "toggle": {
        const i = find(op.fp);
        if (i < 0 || s.items[i]!.kind !== "checkbox") return "fingerprint not found";
        touch(i, (it) => (it.checked = !it.checked));
        return null;
      }
      case "resolve":
      case "unresolve":
      case "replaceLabel": {
        const i = find(op.fp);
        const name = op.op === "replaceLabel" ? op.from : op.label;
        const label = s.items[i]?.labels.find((l) => l.name === name);
        if (i < 0 || !label) return "fingerprint or label not found";
        touch(i, () => {
          if (op.op === "replaceLabel") label.name = op.to;
          else label.resolved = op.op === "resolve";
        });
        return null;
      }
      case "setDates": {
        const set = (t: { start: string | null; due: string | null }) => {
          if (op.start !== undefined) t.start = op.start;
          if (op.due !== undefined) t.due = op.due;
        };
        if (op.target === "note") {
          set(s.summary);
          return null;
        }
        const i = find(op.target);
        if (i < 0) return "fingerprint not found";
        touch(i, set);
        return null;
      }
      case "setNoteKeys": {
        const sum = s.summary as unknown as Record<string, unknown>;
        for (const [k, v] of Object.entries(op.keys)) {
          if (
            k in sum &&
            k !== "id" &&
            k !== "rev" &&
            k !== "title" &&
            k !== "group" &&
            k !== "keys"
          ) {
            sum[k] = v ?? (k === "pinned" || k === "archived" ? false : k === "topics" ? [] : null);
          } else if (v === null) {
            Reflect.deleteProperty(s.keys, k);
            Reflect.deleteProperty(s.summary.keys, k);
          } else {
            s.keys[k] = v;
            if (typeof v === "string" || typeof v === "number" || typeof v === "boolean")
              s.summary.keys[k] = v;
            else Reflect.deleteProperty(s.summary.keys, k);
          }
        }
        return null;
      }
      case "appendItem": {
        const m = /^\s*[-*+] \[([ xX])\] /.exec(op.text);
        const line = s.items.reduce((max, it) => Math.max(max, it.line), -1) + 1;
        s.items.push({
          fp: this.fingerprint(s.summary.id, line),
          noteId: s.summary.id,
          line,
          kind: m ? "checkbox" : "label",
          text: op.text,
          ...(m ? { checked: m[1] !== " " } : {}),
          labels: [...op.text.matchAll(/\[([^[\]\s][^[\]]*)\]/g)]
            .filter((x) => x[1] !== " " && x[1]!.toLowerCase() !== "x")
            .map((x) => ({ name: x[1]!, resolved: false })),
          start: null,
          due: null,
        });
        s.text += (s.text === "" || s.text.endsWith("\n") ? "" : "\n") + op.text + "\n";
        return null;
      }
    }
  }

  private changed(ids: string[], removed: string[]): void {
    this.vaultRev++;
    if (!this.notesSubscribed) return;
    const states = ids.map((id) => this.notes.get(id)).filter((s): s is NoteState => !!s);
    const delta: NotesDelta = {
      rev: this.revision,
      fromRev: `v${this.vaultRev - 1}`,
      emptyGroups: [...(this.options.emptyGroups ?? [])],
      notes: states.map((s) => ({ ...s.summary })),
      items: states.flatMap((s) => s.items.map((i) => ({ ...i }))),
      links: states.flatMap((s) => links(s)),
      removed,
    };
    this.emit("notes.changed", delta);
  }

  private state(id: string): NoteState {
    const s = this.notes.get(id.toUpperCase());
    if (!s) throw new RpcFailure("not-found", "no such note");
    return s;
  }

  private fingerprint(noteId: string, line: number): string {
    return `${noteId}:${line}:${(++this.fpSeq).toString(16).padStart(8, "0")}`;
  }

  private toState(n: FakeNote): NoteState {
    const id = n.id.toUpperCase();
    const items = (n.items ?? []).map((it, line): Item => ({
      fp: this.fingerprint(id, line),
      noteId: id,
      line,
      kind: it.kind,
      text: it.text,
      ...(it.kind === "checkbox" ? { checked: it.checked ?? false } : {}),
      labels: (it.labels ?? []).map((l) => ({ ...l })),
      start: it.start ?? null,
      due: it.due ?? null,
    }));
    return {
      summary: {
        id,
        title: n.title ?? "",
        group: n.group ?? "",
        topics: [...(n.topics ?? [])],
        labels: n.labels ?? [...new Set(items.flatMap((i) => i.labels.map((l) => l.name)))],
        start: n.start ?? null,
        due: n.due ?? null,
        color: n.color ?? null,
        shape: n.shape ?? null,
        pinned: n.pinned ?? false,
        archived: n.archived ?? false,
        keys: Object.fromEntries(
          Object.entries(n.keys ?? {}).filter(
            (e): e is [string, string | number | boolean] =>
              typeof e[1] === "string" || typeof e[1] === "number" || typeof e[1] === "boolean",
          ),
        ),
        rev: "r1",
      },
      items,
      links: (n.links ?? []).map((l) => l.toUpperCase()),
      text: n.text ?? items.map((i) => i.text).join("\n"),
      keys: { ...(n.keys ?? {}) },
    };
  }

  private toFake(s: NoteState | undefined): FakeNote {
    if (!s) return { id: "" };
    return { ...s.summary, text: s.text, items: s.items, links: s.links, keys: s.keys };
  }
}

function links(s: NoteState): NoteLink[] {
  return s.links.map((to) => ({ from: s.summary.id, to }));
}

function bumpRev(rev: string): string {
  const n = Number(/^r(\d+)$/.exec(rev)?.[1] ?? "0");
  return `r${n + 1}`;
}

function fakeUlid(n: number): string {
  return `01FAKE${n.toString().padStart(20, "0")}`.replace(/[ILOU]/g, "0").slice(0, 26);
}

function structuredCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Convenience: a host plus a client that has completed `plugin.hello`. */
export async function startFakePlugin(
  options: FakeHostOptions,
): Promise<{ host: FakeHost; client: PluginClient; hello: HelloResult }> {
  const host = new FakeHost(options);
  const client = host.client();
  const hello = await client.hello();
  return { host, client, hello };
}
