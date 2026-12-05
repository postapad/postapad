// IndexedDB `StorageBackend` (docs/STORAGE.md). One record per note, groups in their own
// store, attachment bytes in OPFS (IndexedDB ArrayBuffer rows as fallback). Every check
// runs inside the same IndexedDB transaction as the write that depends on it, so
// concurrent writers (also from other tabs) cannot interleave between check and write.
// `MemoryBackend` in core is the behavioural reference.

import {
  StorageError,
  checkBlobName,
  checkGroupPath,
  checkText,
  checkVaultFileName,
  groupKey,
  nameKey,
  normalizeId,
  textFacts,
  utf8Length,
  type BlobInfo,
  type CreateOptions,
  type EpochMs,
  type GroupPath,
  type ListOptions,
  type MutationOptions,
  type NoteRecord,
  type NoteSummary,
  type PutBlobOptions,
  type Rev,
  type StorageBackend,
  type StorageCapabilities,
  type StorageEvent,
  type StorageListener,
  type TextFacts,
  type Ulid,
  type Unsubscribe,
  type VaultFileName,
  type VaultFileRecord,
  type VaultFileWriteOptions,
  type WriteOptions,
} from "@postapad/core";
import { deleteOpfsBlobStore, openOpfsBlobStore, type FileBlobStore } from "./blob-store";

/** Prefix of every database this module creates (origin-shared names start with `postapad`). */
export const DB_PREFIX = "postapad-";
export const DEFAULT_DB_NAME = "postapad-notes";
/** BroadcastChannel that carries change events to other tabs. */
export const CHANNEL_NAME = "postapad:storage";

const DB_VERSION = 1;

interface NoteRow extends TextFacts {
  readonly id: string;
  readonly text: string;
  readonly group: GroupPath;
  readonly rev: Rev;
  readonly modifiedAt: EpochMs;
  readonly trashedAt: EpochMs | null;
}

interface GroupRow {
  readonly key: string;
  readonly path: GroupPath;
}

interface BlobRow {
  readonly noteId: string;
  /** `nameKey(name)`. */
  readonly key: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly modifiedAt: EpochMs;
  /** OPFS file name, or `null` when the bytes are in `data`. */
  readonly file: string | null;
  readonly data: ArrayBuffer | null;
}

interface MetaRow {
  readonly k: string;
  readonly n: number;
}

/** A vault file (`.postapad/<name>`), kept in the `meta` store under `vault:<name>`. */
interface VaultFileRow {
  readonly k: string;
  readonly text: string;
  readonly rev: Rev;
  readonly modifiedAt: EpochMs;
}

const vaultKey = (name: VaultFileName): string => `vault:${name}`;

function vaultRecord(name: VaultFileName, row: VaultFileRow): VaultFileRecord {
  return {
    name,
    text: row.text,
    rev: row.rev,
    size: utf8Length(row.text),
    modifiedAt: row.modifiedAt,
    readOnly: null,
  };
}

type StoreName = "notes" | "groups" | "blobs" | "meta";
type WithoutOrigin<E> = E extends unknown ? Omit<E, "origin"> : never;
type EventBody = WithoutOrigin<StorageEvent>;

interface Message {
  readonly db: string;
  readonly from: string;
  readonly events: readonly EventBody[];
}

export type BlobPlacement = "auto" | "idb";

export interface IdbBackendOptions {
  /** Database name; must start with `postapad-`. Default `postapad-notes`. */
  readonly name?: string;
  /** Clock for `modifiedAt` / `trashedAt` (default `Date.now`). */
  readonly now?: () => EpochMs;
  /** `auto` (default): OPFS when it works, else IndexedDB. `idb`: always IndexedDB rows. */
  readonly blobs?: BlobPlacement;
  /** Called after the database was closed because another tab upgrades or deletes it. */
  readonly onVersionChange?: () => void;
}

function promisify<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function mapError(error: unknown): unknown {
  if (error instanceof StorageError) return error;
  if (error instanceof DOMException) {
    if (error.name === "QuotaExceededError") {
      return new StorageError("quota-exceeded", "Storage is full.");
    }
    if (error.name === "InvalidStateError" || error.name === "AbortError") {
      return new StorageError("unavailable", "The storage cannot be reached.");
    }
  }
  return error;
}

function blobInfo(row: BlobRow): BlobInfo {
  return { name: row.name, size: row.size, type: row.type, modifiedAt: row.modifiedAt };
}

function summaryOf(row: NoteRow): NoteSummary {
  return {
    id: row.id as Ulid,
    rev: row.rev,
    group: row.group,
    size: row.size,
    modifiedAt: row.modifiedAt,
    trashedAt: row.trashedAt,
    frontmatter: row.frontmatter,
    metadata: row.metadata,
    textId: row.textId,
    readOnly: row.readOnly,
  };
}

/** The open transaction handed to a mutation body. Await only these calls inside it. */
class Tx {
  constructor(private readonly tx: IDBTransaction) {}

  get<T>(store: StoreName, key: IDBValidKey): Promise<T | undefined> {
    return promisify(this.tx.objectStore(store).get(key)) as Promise<T | undefined>;
  }
  all<T>(store: StoreName): Promise<T[]> {
    return promisify(this.tx.objectStore(store).getAll()) as Promise<T[]>;
  }
  blobsOf(noteId: string): Promise<BlobRow[]> {
    return promisify(
      this.tx.objectStore("blobs").index("noteId").getAll(IDBKeyRange.only(noteId)),
    ) as Promise<BlobRow[]>;
  }
  put(store: StoreName, value: unknown): Promise<unknown> {
    return promisify(this.tx.objectStore(store).put(value));
  }
  delete(store: StoreName, key: IDBValidKey): Promise<unknown> {
    return promisify(this.tx.objectStore(store).delete(key));
  }
  async nextRev(): Promise<Rev> {
    const row = await this.get<MetaRow>("meta", "rev");
    const n = (row?.n ?? 0) + 1;
    await this.put("meta", { k: "rev", n } satisfies MetaRow);
    return String(n);
  }
}

export class IdbBackend implements StorageBackend {
  readonly capabilities: StorageCapabilities;
  readonly name: string;
  private readonly now: () => EpochMs;
  private readonly listeners = new Set<StorageListener>();
  private readonly instanceId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  private readonly channel: BroadcastChannel | null;
  private closed = false;

  private constructor(
    name: string,
    private db: IDBDatabase,
    private readonly files: FileBlobStore | null,
    options: IdbBackendOptions,
  ) {
    this.name = name;
    this.now = options.now ?? Date.now;
    this.capabilities = Object.freeze({
      kind: "idb",
      persistent: true,
      folders: false,
      fileNames: false,
      blobs: true,
      externalChanges: true,
      vaultFiles: true,
    });
    db.onversionchange = () => {
      // Another tab (or a newer app version) wants to upgrade or delete the database:
      // release it right away so that is not blocked, and tell listeners to reload.
      this.shutdown(true);
      options.onVersionChange?.();
    };
    db.onclose = () => this.shutdown(true);
    this.channel =
      typeof BroadcastChannel === "function" ? new BroadcastChannel(CHANNEL_NAME) : null;
    if (this.channel) {
      this.channel.onmessage = (e: MessageEvent<Message>) => this.receive(e.data);
    }
  }

  /** Opens (creating when needed) the database. */
  static async open(options: IdbBackendOptions = {}): Promise<IdbBackend> {
    const name = options.name ?? DEFAULT_DB_NAME;
    if (!name.startsWith(DB_PREFIX)) {
      throw new StorageError("invalid-input", `Database names start with "${DB_PREFIX}".`);
    }
    if (typeof indexedDB === "undefined") {
      throw new StorageError("unavailable", "IndexedDB is not available.");
    }
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, DB_VERSION);
      request.onupgradeneeded = () => {
        const d = request.result;
        d.createObjectStore("notes", { keyPath: "id" });
        d.createObjectStore("groups", { keyPath: "key" });
        const blobs = d.createObjectStore("blobs", { keyPath: ["noteId", "key"] });
        blobs.createIndex("noteId", "noteId");
        d.createObjectStore("meta", { keyPath: "k" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => undefined; // waits until the other tab closes its connection
    }).catch(() => {
      throw new StorageError("unavailable", "The database could not be opened.");
    });
    const files = options.blobs === "idb" ? null : await openOpfsBlobStore(name);
    return new IdbBackend(name, db, files, options);
  }

  /** Deletes a database and its OPFS files. Close every backend on it first. */
  static async destroy(name: string): Promise<void> {
    if (!name.startsWith(DB_PREFIX)) {
      throw new StorageError("invalid-input", `Database names start with "${DB_PREFIX}".`);
    }
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
    await deleteOpfsBlobStore(name);
  }

  /** True when attachment bytes go to OPFS (else into IndexedDB rows). */
  get usesOpfs(): boolean {
    return this.files !== null;
  }

  // ---- notes ----

  async list(options: ListOptions = {}): Promise<NoteSummary[]> {
    const inTrash = (options.in ?? "notes") === "trash";
    return this.run(["notes"], "readonly", async (t) => {
      const rows = await t.all<NoteRow>("notes");
      return rows.filter((r) => (r.trashedAt !== null) === inTrash).map(summaryOf);
    });
  }

  async read(id: string): Promise<NoteRecord> {
    const key = normalizeId(id);
    return this.run(["notes"], "readonly", async (t) => {
      const row = await this.getNote(t, key);
      return { ...summaryOf(row), text: row.text };
    });
  }

  async create(text: string, options: CreateOptions = {}): Promise<NoteSummary> {
    checkText(text);
    const group = checkGroupPath(options.group ?? "", true);
    const facts = textFacts(text);
    if (facts.textId === null) {
      throw new StorageError("invalid-input", "A new note needs a valid id in its frontmatter.");
    }
    const id = facts.textId;
    return this.mutate(["notes", "groups", "meta"], async (t, events) => {
      if (await t.get("notes", id)) {
        throw new StorageError("already-exists", "A note with this id exists.");
      }
      const groups = await this.loadGroups(t);
      for (const path of await this.ensureGroups(t, groups, group)) {
        events.push({ kind: "group", change: "created", path });
      }
      const row: NoteRow = {
        ...facts,
        id,
        text,
        group,
        rev: await t.nextRev(),
        modifiedAt: this.now(),
        trashedAt: null,
      };
      await t.put("notes", row);
      events.push({ kind: "note", change: "created", id: row.id as Ulid, rev: row.rev });
      return summaryOf(row);
    });
  }

  async write(id: string, text: string, options: WriteOptions): Promise<NoteSummary> {
    checkText(text);
    if (typeof options?.expectedRev !== "string") {
      throw new StorageError("invalid-input", "write needs expectedRev.");
    }
    const key = normalizeId(id);
    const facts = textFacts(text);
    return this.mutate(["notes", "meta"], async (t, events) => {
      const row = await this.getNote(t, key);
      this.checkRev(row, options.expectedRev);
      this.assertNotTrashed(row);
      if (row.text === text) return summaryOf(row);
      const next: NoteRow = {
        ...facts,
        id: row.id,
        text,
        group: row.group,
        rev: await t.nextRev(),
        modifiedAt: this.now(),
        trashedAt: null,
      };
      await t.put("notes", next);
      events.push({ kind: "note", change: "updated", id: key, rev: next.rev });
      return summaryOf(next);
    });
  }

  async move(id: string, group: GroupPath, options: MutationOptions = {}): Promise<NoteSummary> {
    checkGroupPath(group, true);
    const key = normalizeId(id);
    return this.mutate(["notes", "groups", "meta"], async (t, events) => {
      const row = await this.getNote(t, key);
      this.checkRev(row, options.expectedRev);
      this.assertNotTrashed(row);
      if (row.group === group) return summaryOf(row);
      const groups = await this.loadGroups(t);
      const created = await this.ensureGroups(t, groups, group);
      const next: NoteRow = { ...row, group, rev: await t.nextRev(), modifiedAt: this.now() };
      await t.put("notes", next);
      for (const path of created) events.push({ kind: "group", change: "created", path });
      events.push({ kind: "note", change: "moved", id: key, rev: next.rev });
      return summaryOf(next);
    });
  }

  // ---- trash ----

  async trash(id: string, options: MutationOptions = {}): Promise<NoteSummary> {
    const key = normalizeId(id);
    return this.mutate(["notes", "meta"], async (t, events) => {
      const row = await this.getNote(t, key);
      this.checkRev(row, options.expectedRev);
      this.assertNotTrashed(row);
      const next: NoteRow = { ...row, trashedAt: this.now(), rev: await t.nextRev() };
      await t.put("notes", next);
      events.push({ kind: "note", change: "trashed", id: key, rev: next.rev });
      return summaryOf(next);
    });
  }

  async restore(id: string, options: MutationOptions = {}): Promise<NoteSummary> {
    const key = normalizeId(id);
    return this.mutate(["notes", "groups", "meta"], async (t, events) => {
      const row = await this.getNote(t, key);
      this.checkRev(row, options.expectedRev);
      if (row.trashedAt === null) {
        throw new StorageError("not-trashed", "The note is not in the trash.");
      }
      // The original group may have been deleted or renamed meanwhile: reuse an existing
      // spelling of each folder, create the rest. Restoring never fails on the group.
      const groups = await this.loadGroups(t);
      const group = this.resolveSpelling(groups, row.group);
      const created = await this.ensureGroups(t, groups, group);
      const next: NoteRow = { ...row, group, trashedAt: null, rev: await t.nextRev() };
      await t.put("notes", next);
      for (const path of created) events.push({ kind: "group", change: "created", path });
      events.push({ kind: "note", change: "restored", id: key, rev: next.rev });
      return summaryOf(next);
    });
  }

  async purge(id: string, options: MutationOptions = {}): Promise<void> {
    const key = normalizeId(id);
    await this.mutate(["notes", "blobs"], async (t, events) => {
      const row = await this.getNote(t, key);
      this.checkRev(row, options.expectedRev);
      if (row.trashedAt === null) {
        throw new StorageError(
          "not-trashed",
          "Only a note in the trash can be removed permanently.",
        );
      }
      for (const blob of await t.blobsOf(key)) await t.delete("blobs", [key, blob.key]);
      await t.delete("notes", key);
      events.push({ kind: "note", change: "purged", id: key, rev: null });
    });
    // Rows are gone for good; drop the bytes. A crash before this leaves only orphan files.
    await this.files?.removeNote(key);
  }

  // ---- groups ----

  async listGroups(): Promise<GroupPath[]> {
    return this.run(["groups"], "readonly", async (t) => {
      const rows = await t.all<GroupRow>("groups");
      return rows.map((r) => r.path).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    });
  }

  async createGroup(path: GroupPath): Promise<void> {
    checkGroupPath(path, false);
    await this.mutate(["groups"], async (t, events) => {
      const groups = await this.loadGroups(t);
      for (const p of await this.ensureGroups(t, groups, path)) {
        events.push({ kind: "group", change: "created", path: p });
      }
    });
  }

  async renameGroup(from: GroupPath, to: GroupPath): Promise<void> {
    checkGroupPath(from, false);
    checkGroupPath(to, false);
    const fromKey = groupKey(from);
    const toKey = groupKey(to);
    await this.mutate(["notes", "groups", "meta"], async (t, events) => {
      const groups = await this.loadGroups(t);
      if (groups.get(fromKey) !== from) throw new StorageError("not-found", "No such group.");
      if (from === to) return;
      if (toKey.startsWith(fromKey + "/")) {
        throw new StorageError("invalid-input", "A group cannot move into itself.");
      }
      // A case-only rename keeps the key; anything else must not collide.
      if (toKey !== fromKey && groups.has(toKey)) {
        throw new StorageError("already-exists", "A group with this name exists.");
      }
      const parent = to.includes("/") ? to.slice(0, to.lastIndexOf("/")) : "";
      // Check ancestors of `to` before changing anything.
      if (parent !== "") this.planGroups(groups, parent);

      const moved: Array<[string, GroupPath]> = [];
      for (const [key, path] of groups) {
        if (key === fromKey || key.startsWith(fromKey + "/")) moved.push([key, path]);
      }
      const mapPath = (path: GroupPath): GroupPath => to + path.slice(from.length);
      const created = parent !== "" ? await this.ensureGroups(t, groups, parent) : [];
      for (const [key] of moved) {
        groups.delete(key);
        await t.delete("groups", key);
      }
      for (const [, path] of moved) {
        const next = mapPath(path);
        groups.set(groupKey(next), next);
        await t.put("groups", { key: groupKey(next), path: next } satisfies GroupRow);
      }
      const movedNotes: NoteRow[] = [];
      for (const row of await t.all<NoteRow>("notes")) {
        if (row.trashedAt !== null) continue; // trashed notes keep their original group
        const k = groupKey(row.group);
        if (k === fromKey || k.startsWith(fromKey + "/")) {
          const next: NoteRow = {
            ...row,
            group: mapPath(row.group),
            rev: await t.nextRev(),
            modifiedAt: this.now(),
          };
          await t.put("notes", next);
          movedNotes.push(next);
        }
      }
      for (const p of created) events.push({ kind: "group", change: "created", path: p });
      events.push({ kind: "group", change: "renamed", path: to, from });
      for (const row of movedNotes) {
        events.push({ kind: "note", change: "moved", id: row.id as Ulid, rev: row.rev });
      }
    });
  }

  async deleteGroup(path: GroupPath): Promise<void> {
    checkGroupPath(path, false);
    const key = groupKey(path);
    await this.mutate(["notes", "groups"], async (t, events) => {
      const groups = await this.loadGroups(t);
      if (groups.get(key) !== path) throw new StorageError("not-found", "No such group.");
      for (const k of groups.keys()) {
        if (k.startsWith(key + "/"))
          throw new StorageError("not-empty", "The group has subgroups.");
      }
      for (const row of await t.all<NoteRow>("notes")) {
        if (row.trashedAt === null && groupKey(row.group) === key) {
          throw new StorageError("not-empty", "The group has notes.");
        }
      }
      await t.delete("groups", key);
      events.push({ kind: "group", change: "deleted", path });
    });
  }

  // ---- attachments ----

  async putBlob(
    noteId: string,
    name: string,
    data: Uint8Array,
    options: PutBlobOptions = {},
  ): Promise<BlobInfo> {
    checkBlobName(name);
    if (!(data instanceof Uint8Array)) {
      throw new StorageError("invalid-input", "Data must be bytes.");
    }
    const id = normalizeId(noteId);
    const key = nameKey(name);
    const bytes = data.slice();
    this.assertOpen();

    // Bytes first (a file with a name nobody else uses), then the row that makes them
    // visible. If the checks in the transaction fail, the new file is deleted again.
    let file: string | null = null;
    if (this.files) {
      file = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.bin`;
      try {
        await this.files.write(id, file, bytes);
      } catch (error) {
        if (error instanceof StorageError) throw error;
        file = null; // OPFS refused this write: keep the bytes in IndexedDB instead
      }
    }
    let replaced: BlobRow | undefined;
    try {
      const info = await this.mutate(["notes", "blobs"], async (t, events) => {
        const row = await this.getNote(t, id);
        this.assertNotTrashed(row);
        const old = await t.get<BlobRow>("blobs", [id, key]);
        if (old && old.name !== name) {
          throw new StorageError("already-exists", "An attachment with this name exists.");
        }
        replaced = old;
        const next: BlobRow = {
          noteId: id,
          key,
          name,
          type: options.type ?? "",
          size: bytes.byteLength,
          modifiedAt: this.now(),
          file,
          data: file === null ? bytes.buffer.slice(0) : null,
        };
        await t.put("blobs", next);
        events.push({ kind: "blob", change: "put", noteId: id, name });
        return blobInfo(next);
      });
      if (replaced?.file && replaced.file !== file) await this.files?.remove(id, replaced.file);
      return info;
    } catch (error) {
      if (file !== null) await this.files?.remove(id, file);
      throw error;
    }
  }

  async getBlob(noteId: string, name: string): Promise<Uint8Array> {
    checkBlobName(name);
    const id = normalizeId(noteId);
    const key = nameKey(name);
    const row = await this.run(["notes", "blobs"], "readonly", async (t) => {
      await this.getNote(t, id);
      const blob = await t.get<BlobRow>("blobs", [id, key]);
      if (!blob || blob.name !== name) throw new StorageError("not-found", "No such attachment.");
      return blob;
    });
    if (row.file !== null) {
      const bytes = await this.files?.read(id, row.file);
      if (!bytes) throw new StorageError("not-found", "The attachment data is missing.");
      return bytes;
    }
    return new Uint8Array(row.data!.slice(0));
  }

  async listBlobs(noteId: string): Promise<BlobInfo[]> {
    const id = normalizeId(noteId);
    return this.run(["notes", "blobs"], "readonly", async (t) => {
      await this.getNote(t, id);
      return (await t.blobsOf(id))
        .map(blobInfo)
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    });
  }

  // ---- vault files ----

  async readVaultFile(name: VaultFileName): Promise<VaultFileRecord> {
    const key = checkVaultFileName(name);
    return this.run(["meta"], "readonly", async (t) => {
      const row = await t.get<VaultFileRow>("meta", vaultKey(key));
      if (!row) throw new StorageError("not-found", "No such vault file.");
      return vaultRecord(key, row);
    });
  }

  async writeVaultFile(
    name: VaultFileName,
    text: string,
    options: VaultFileWriteOptions,
  ): Promise<VaultFileRecord> {
    const key = checkVaultFileName(name);
    checkText(text);
    const expected = options?.expectedRev;
    if (expected !== null && typeof expected !== "string") {
      throw new StorageError("invalid-input", "writeVaultFile needs expectedRev (a rev or null).");
    }
    return this.mutate(["meta"], async (t, events) => {
      const old = await t.get<VaultFileRow>("meta", vaultKey(key));
      if ((old?.rev ?? null) !== expected) {
        throw new StorageError(
          "conflict",
          "The vault file changed since it was read.",
          old?.rev ?? null,
        );
      }
      if (old && old.text === text) return vaultRecord(key, old);
      const row: VaultFileRow = {
        k: vaultKey(key),
        text,
        rev: await t.nextRev(),
        modifiedAt: this.now(),
      };
      await t.put("meta", row);
      events.push({ kind: "vault-file", change: "written", name: key, rev: row.rev });
      return vaultRecord(key, row);
    });
  }

  // ---- events, lifecycle ----

  watch(listener: StorageListener): Unsubscribe {
    this.assertOpen();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    this.shutdown(false);
  }

  // ---- internals ----

  /** Closes the database and the channel. With `notify`, listeners first get a `reset`. */
  private shutdown(notify: boolean): void {
    if (this.closed) return;
    this.closed = true;
    if (notify) this.deliver({ kind: "reset" }, "external");
    this.listeners.clear();
    this.channel?.close();
    try {
      this.db.close();
    } catch {
      // Already closed.
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new StorageError("unavailable", "The storage is closed.");
  }

  /** Runs `body` in one transaction; any throw aborts it and rejects with the mapped error. */
  private async run<T>(
    stores: StoreName[],
    mode: IDBTransactionMode,
    body: (t: Tx) => Promise<T>,
  ): Promise<T> {
    this.assertOpen();
    let tx: IDBTransaction;
    try {
      tx = this.db.transaction(stores, mode);
    } catch (error) {
      throw mapError(error);
    }
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new DOMException("aborted", "AbortError"));
    });
    done.catch(() => undefined);
    let result: T;
    try {
      result = await body(new Tx(tx));
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // Already finished or aborted.
      }
      throw mapError(error);
    }
    try {
      await done;
    } catch (error) {
      throw mapError(error);
    }
    return result;
  }

  /** A read-write transaction; the events it collected are delivered after it committed. */
  private async mutate<T>(
    stores: StoreName[],
    body: (t: Tx, events: EventBody[]) => Promise<T>,
  ): Promise<T> {
    const events: EventBody[] = [];
    const result = await this.run(stores, "readwrite", (t) => body(t, events));
    if (events.length > 0) {
      for (const event of events) this.deliver(event, "local");
      try {
        this.channel?.postMessage({
          db: this.name,
          from: this.instanceId,
          events,
        } satisfies Message);
      } catch {
        // A closed channel must not fail a committed write.
      }
    }
    return result;
  }

  private receive(message: Message): void {
    if (this.closed || !message || message.db !== this.name || message.from === this.instanceId) {
      return;
    }
    for (const event of message.events) this.deliver(event, "external");
  }

  private deliver(event: EventBody, origin: "local" | "external"): void {
    const full = { ...event, origin } as StorageEvent;
    for (const listener of [...this.listeners]) {
      try {
        listener(full);
      } catch {
        // A failing listener must not break the mutation or other listeners.
      }
    }
  }

  private async getNote(t: Tx, id: string): Promise<NoteRow> {
    const row = await t.get<NoteRow>("notes", id);
    if (!row) throw new StorageError("not-found", "No such note.");
    return row;
  }

  private checkRev(row: NoteRow, expectedRev: Rev | undefined): void {
    if (expectedRev !== undefined && expectedRev !== row.rev) {
      throw new StorageError("conflict", "The note changed since it was read.", row.rev);
    }
  }

  private assertNotTrashed(row: NoteRow): void {
    if (row.trashedAt !== null) throw new StorageError("trashed", "The note is in the trash.");
  }

  private async loadGroups(t: Tx): Promise<Map<string, GroupPath>> {
    const map = new Map<string, GroupPath>();
    for (const row of await t.all<GroupRow>("groups")) map.set(row.key, row.path);
    return map;
  }

  /** Ancestors-first paths of `group` that do not exist yet; throws on a spelling clash. */
  private planGroups(groups: Map<string, GroupPath>, group: GroupPath): GroupPath[] {
    if (group === "") return [];
    const segments = group.split("/");
    const missing: GroupPath[] = [];
    for (let i = 1; i <= segments.length; i++) {
      const path = segments.slice(0, i).join("/");
      const existing = groups.get(groupKey(path));
      if (existing === undefined) missing.push(path);
      else if (existing !== path) {
        throw new StorageError(
          "already-exists",
          "A group with this name exists in another spelling.",
        );
      }
    }
    return missing;
  }

  private async ensureGroups(
    t: Tx,
    groups: Map<string, GroupPath>,
    group: GroupPath,
  ): Promise<GroupPath[]> {
    const missing = this.planGroups(groups, group);
    for (const path of missing) {
      groups.set(groupKey(path), path);
      await t.put("groups", { key: groupKey(path), path } satisfies GroupRow);
    }
    return missing;
  }

  private resolveSpelling(groups: Map<string, GroupPath>, group: GroupPath): GroupPath {
    if (group === "") return group;
    let resolved = "";
    for (const segment of group.split("/")) {
      const candidate = resolved === "" ? segment : `${resolved}/${segment}`;
      resolved = groups.get(groupKey(candidate)) ?? candidate;
    }
    return resolved;
  }
}
