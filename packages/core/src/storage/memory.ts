// In-memory `StorageBackend` (docs/STORAGE.md). Used by tests, as the reference
// implementation of the contract, and for a session-only mode. Several backend
// instances may share one `MemoryStore` to act like several tabs on one database:
// each sees the others' changes as `external` events.
// Pure TypeScript: no DOM, Node or Electron APIs.

import type { GroupPath, Ulid } from "../format/types";
import { StorageError, isStorageError } from "./errors";
import { PRUNE_LOG_LIMIT, planRetention } from "../revisions/retention";
import { isInGroup } from "./groups";
import { ulid } from "../format/ulid";
import {
  appendLedgerLines,
  contentHash,
  entryHash,
  genesisLine,
  parseLedgerLine,
  type LedgerEvent,
  type LedgerHead,
} from "../ledger/format";
import { planLedgerCatchUp } from "../ledger/writer";
import type {
  BlobInfo,
  ListBlobsOptions,
  NoteBlobInfo,
  CreateManyItem,
  CreateManyOptions,
  CreateManyResult,
  CreateOptions,
  EpochMs,
  GroupTrashResult,
  LedgerContents,
  LedgerStatus,
  ListOptions,
  MutationOptions,
  NoteRecord,
  NoteSummary,
  PruneRecord,
  PutBlobOptions,
  RestoreRevisionOptions,
  RestoreRevisionResult,
  RetentionPolicy,
  Rev,
  RevisionAuthor,
  RevisionHistory,
  RevisionInfo,
  RevisionReason,
  RevisionRecord,
  SaveRevisionOptions,
  SaveRevisionResult,
  StorageBackend,
  StorageCapabilities,
  StorageEvent,
  StorageListener,
  Unsubscribe,
  VaultFileDir,
  VaultFileName,
  VaultFileRecord,
  VaultFileWriteOptions,
  WriteOptions,
} from "./types";
import {
  checkBlobName,
  checkGroupPath,
  checkRetention,
  checkRevisionAuthors,
  checkRevisionId,
  checkText,
  checkFolderVaultFileName,
  checkVaultFileDir,
  checkVaultFileName,
  groupKey,
  nameKey,
  normalizeId,
  textFacts,
  utf8Length,
  type TextFacts,
} from "./validate";

interface StoredBlob {
  readonly name: string;
  readonly data: Uint8Array;
  readonly type: string;
  readonly modifiedAt: EpochMs;
  trashedAt: EpochMs | null;
}

interface StoredNote {
  readonly id: Ulid;
  text: string;
  facts: TextFacts;
  rev: Rev;
  group: GroupPath;
  modifiedAt: EpochMs;
  trashedAt: EpochMs | null;
  /** Keyed by `nameKey(name)`. */
  readonly blobs: Map<string, StoredBlob>;
  /** Oldest first. */
  readonly revisions: StoredRevision[];
  /** Newest first, at most `PRUNE_LOG_LIMIT`. */
  pruned: PruneRecord[];
}

interface StoredRevision {
  readonly info: RevisionInfo;
  readonly text: string;
}

type WithoutOrigin<E> = E extends unknown ? Omit<E, "origin"> : never;
type EventBody = WithoutOrigin<StorageEvent>;

interface StoredVaultFile {
  readonly text: string;
  readonly rev: Rev;
  readonly modifiedAt: EpochMs;
}

/** The device's history ledger of this store (docs/LEDGER.md). */
interface StoredLedger {
  readonly ledgerId: Ulid;
  enabled: boolean;
  /** Every line, without LF. */
  readonly lines: string[];
  head: LedgerHead;
}

/** The shared state behind one or more `MemoryBackend` instances ("the database"). */
export class MemoryStore {
  /** @internal */ readonly notes = new Map<Ulid, StoredNote>();
  /** @internal Keyed by `groupKey(path)`. */ readonly groups = new Map<string, GroupPath>();
  /** @internal */ readonly backends = new Set<MemoryBackend>();
  /** @internal */ readonly vaultFiles = new Map<VaultFileName, StoredVaultFile>();
  /** @internal Files moved to the vault's trash (`trashVaultFile`); never listed, bytes kept. */
  readonly vaultTrash: { name: VaultFileName; file: StoredVaultFile; at: EpochMs }[] = [];
  /** @internal The history ledger; `null` until it is first turned on. */
  ledger: StoredLedger | null = null;
  private counter = 0;

  /** @internal */ nextRev(): Rev {
    this.counter += 1;
    return String(this.counter);
  }
}

export interface MemoryBackendOptions {
  /** Share state with other instances (default: a new, empty store). */
  readonly store?: MemoryStore;
  /** Clock for `modifiedAt` / `trashedAt` (default `Date.now`). */
  readonly now?: () => EpochMs;
  /** Support attachments (default `true`). */
  readonly blobs?: boolean;
  /** Support vault files in `.postapad/` (default `true`). */
  readonly vaultFiles?: boolean;
  /** Support local revision history (default `true`). */
  readonly revisions?: boolean;
  /** Support the history ledger (default: as `revisions`). */
  readonly ledger?: boolean;
}

function freezeFacts(facts: TextFacts): TextFacts {
  if (facts.metadata.topics) Object.freeze(facts.metadata.topics);
  Object.freeze(facts.metadata);
  return Object.freeze(facts);
}

function blobInfo(b: StoredBlob): BlobInfo {
  return {
    name: b.name,
    size: b.data.byteLength,
    type: b.type,
    modifiedAt: b.modifiedAt,
    trashedAt: b.trashedAt,
  };
}

function vaultRecord(name: VaultFileName, f: StoredVaultFile): VaultFileRecord {
  return {
    name,
    text: f.text,
    rev: f.rev,
    size: utf8Length(f.text),
    modifiedAt: f.modifiedAt,
    readOnly: null,
  };
}

export class MemoryBackend implements StorageBackend {
  readonly capabilities: StorageCapabilities;
  private readonly store: MemoryStore;
  private readonly now: () => EpochMs;
  private readonly listeners = new Set<StorageListener>();
  private closed = false;

  constructor(options: MemoryBackendOptions = {}) {
    this.store = options.store ?? new MemoryStore();
    this.now = options.now ?? Date.now;
    this.capabilities = Object.freeze({
      kind: "memory",
      persistent: false,
      folders: false,
      fileNames: false,
      blobs: options.blobs ?? true,
      externalChanges: true,
      vaultFiles: options.vaultFiles ?? true,
      revisions: options.revisions ?? true,
      ledger: (options.revisions ?? true) && (options.ledger ?? true),
    });
    this.store.backends.add(this);
  }

  // ---- notes ----

  async list(options: ListOptions = {}): Promise<NoteSummary[]> {
    this.assertOpen();
    const inTrash = (options.in ?? "notes") === "trash";
    const out: NoteSummary[] = [];
    for (const note of this.store.notes.values()) {
      if ((note.trashedAt !== null) === inTrash) out.push(this.summary(note));
    }
    return out;
  }

  async read(id: string): Promise<NoteRecord> {
    this.assertOpen();
    const note = this.get(id);
    return { ...this.summary(note), text: note.text };
  }

  async readMany(ids: readonly string[]): Promise<(NoteRecord | null)[]> {
    this.assertOpen();
    const keys = ids.map((id) => normalizeId(id));
    return keys.map((key) => {
      const note = this.store.notes.get(key);
      return note ? { ...this.summary(note), text: note.text } : null;
    });
  }

  async create(text: string, options: CreateOptions = {}): Promise<NoteSummary> {
    this.assertOpen();
    checkText(text);
    const group = checkGroupPath(options.group ?? "", true);
    const facts = textFacts(text);
    if (facts.textId === null) {
      throw new StorageError("invalid-input", "A new note needs a valid id in its frontmatter.");
    }
    const id = facts.textId;
    if (this.store.notes.has(id))
      throw new StorageError("already-exists", "A note with this id exists.");
    const created = this.ensureGroups(group);
    const note: StoredNote = {
      id,
      text,
      facts: freezeFacts(facts),
      rev: this.store.nextRev(),
      group,
      modifiedAt: this.now(),
      trashedAt: null,
      blobs: new Map(),
      revisions: [],
      pruned: [],
    };
    this.store.notes.set(id, note);
    for (const path of created) this.emit({ kind: "group", change: "created", path });
    this.emit({ kind: "note", change: "created", id, rev: note.rev });
    return this.summary(note);
  }

  async createMany(
    items: readonly CreateManyItem[],
    options: CreateManyOptions = {},
  ): Promise<CreateManyResult[]> {
    this.assertOpen();
    const size = Math.max(1, Math.floor(options.chunkSize ?? 100));
    const out: CreateManyResult[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      try {
        out.push({
          ok: true,
          note: await this.create(item.text, item.group === undefined ? {} : { group: item.group }),
        });
      } catch (error) {
        if (!isStorageError(error)) throw error;
        out.push({ ok: false, error });
      }
      if ((i + 1) % size === 0 || i + 1 === items.length) options.onChunk?.(i + 1, items.length);
    }
    return out;
  }

  async write(id: string, text: string, options: WriteOptions): Promise<NoteSummary> {
    this.assertOpen();
    checkText(text);
    if (typeof (options as WriteOptions | undefined)?.expectedRev !== "string") {
      throw new StorageError("invalid-input", "write needs expectedRev.");
    }
    const note = this.get(id);
    this.checkRev(note, options.expectedRev);
    this.assertNotTrashed(note);
    if (note.text === text) return this.summary(note);
    note.text = text;
    note.facts = freezeFacts(textFacts(text));
    this.touch(note);
    this.emit({ kind: "note", change: "updated", id: note.id, rev: note.rev });
    return this.summary(note);
  }

  async move(id: string, group: GroupPath, options: MutationOptions = {}): Promise<NoteSummary> {
    this.assertOpen();
    checkGroupPath(group, true);
    const note = this.get(id);
    this.checkRev(note, options.expectedRev);
    this.assertNotTrashed(note);
    if (note.group === group) return this.summary(note);
    const created = this.ensureGroups(group);
    note.group = group;
    this.touch(note);
    for (const path of created) this.emit({ kind: "group", change: "created", path });
    this.emit({ kind: "note", change: "moved", id: note.id, rev: note.rev });
    return this.summary(note);
  }

  // ---- trash ----

  async trash(id: string, options: MutationOptions = {}): Promise<NoteSummary> {
    this.assertOpen();
    const note = this.get(id);
    this.checkRev(note, options.expectedRev);
    this.assertNotTrashed(note);
    note.trashedAt = this.now();
    note.rev = this.store.nextRev();
    this.emit({ kind: "note", change: "trashed", id: note.id, rev: note.rev });
    return this.summary(note);
  }

  async restore(id: string, options: MutationOptions = {}): Promise<NoteSummary> {
    this.assertOpen();
    const note = this.get(id);
    this.checkRev(note, options.expectedRev);
    if (note.trashedAt === null)
      throw new StorageError("not-trashed", "The note is not in the trash.");
    // The original group may have been deleted or renamed meanwhile: reuse an existing
    // spelling of each folder, create the rest. Restoring never fails on the group.
    const group = this.resolveSpelling(note.group);
    const created = this.ensureGroups(group);
    note.group = group;
    note.trashedAt = null;
    note.rev = this.store.nextRev();
    for (const path of created) this.emit({ kind: "group", change: "created", path });
    this.emit({ kind: "note", change: "restored", id: note.id, rev: note.rev });
    return this.summary(note);
  }

  async purge(id: string, options: MutationOptions = {}): Promise<void> {
    this.assertOpen();
    const note = this.get(id);
    this.checkRev(note, options.expectedRev);
    if (note.trashedAt === null) {
      throw new StorageError("not-trashed", "Only a note in the trash can be removed permanently.");
    }
    this.store.notes.delete(note.id);
    this.appendLedger([{ kind: "purge", noteId: note.id }]);
    this.emit({ kind: "note", change: "purged", id: note.id, rev: null });
  }

  // ---- groups ----

  async listGroups(): Promise<GroupPath[]> {
    this.assertOpen();
    return [...this.store.groups.values()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  async createGroup(path: GroupPath): Promise<void> {
    this.assertOpen();
    checkGroupPath(path, false);
    const created = this.ensureGroups(path);
    for (const p of created) this.emit({ kind: "group", change: "created", path: p });
  }

  async renameGroup(from: GroupPath, to: GroupPath): Promise<void> {
    this.assertOpen();
    checkGroupPath(from, false);
    checkGroupPath(to, false);
    const fromKey = groupKey(from);
    const toKey = groupKey(to);
    const existing = this.store.groups.get(fromKey);
    if (existing === undefined || existing !== from) {
      throw new StorageError("not-found", "No such group.");
    }
    if (from === to) return;
    if (toKey.startsWith(fromKey + "/")) {
      throw new StorageError("invalid-input", "A group cannot move into itself.");
    }
    // A case-only rename keeps the key; anything else must not collide.
    if (toKey !== fromKey && this.store.groups.has(toKey)) {
      throw new StorageError("already-exists", "A group with this name exists.");
    }
    const parent = to.includes("/") ? to.slice(0, to.lastIndexOf("/")) : "";
    // Check ancestors of `to` before changing anything.
    if (parent !== "") this.planGroups(parent);

    const moved: [string, GroupPath][] = [];
    for (const [key, path] of this.store.groups) {
      if (key === fromKey || key.startsWith(fromKey + "/")) moved.push([key, path]);
    }
    const mapPath = (path: GroupPath): GroupPath => to + path.slice(from.length);
    const created = parent !== "" ? this.ensureGroups(parent) : [];
    for (const [key] of moved) this.store.groups.delete(key);
    for (const [, path] of moved) {
      const next = mapPath(path);
      this.store.groups.set(groupKey(next), next);
    }
    const movedNotes: StoredNote[] = [];
    for (const note of this.store.notes.values()) {
      if (note.trashedAt !== null) continue; // trashed notes keep their original group
      const k = groupKey(note.group);
      if (k === fromKey || k.startsWith(fromKey + "/")) {
        note.group = mapPath(note.group);
        this.touch(note);
        movedNotes.push(note);
      }
    }
    for (const p of created) this.emit({ kind: "group", change: "created", path: p });
    this.emit({ kind: "group", change: "renamed", path: to, from });
    for (const note of movedNotes) {
      this.emit({ kind: "note", change: "moved", id: note.id, rev: note.rev });
    }
  }

  async deleteGroup(path: GroupPath): Promise<void> {
    this.assertOpen();
    checkGroupPath(path, false);
    const key = groupKey(path);
    if (this.store.groups.get(key) !== path) throw new StorageError("not-found", "No such group.");
    for (const k of this.store.groups.keys()) {
      if (k.startsWith(key + "/")) throw new StorageError("not-empty", "The group has subgroups.");
    }
    for (const note of this.store.notes.values()) {
      if (note.trashedAt === null && groupKey(note.group) === key) {
        throw new StorageError("not-empty", "The group has notes.");
      }
    }
    this.store.groups.delete(key);
    this.emit({ kind: "group", change: "deleted", path });
  }

  async trashGroup(path: GroupPath): Promise<GroupTrashResult> {
    this.assertOpen();
    checkGroupPath(path, false);
    const key = groupKey(path);
    if (this.store.groups.get(key) !== path) throw new StorageError("not-found", "No such group.");
    const removed = [...this.store.groups.values()]
      .filter((g) => isInGroup(g, path))
      .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    const hit = [...this.store.notes.values()].filter(
      (n) => n.trashedAt === null && isInGroup(n.group, path),
    );
    const trashedAt = hit.length > 0 ? this.now() : null;
    for (const note of hit) {
      note.trashedAt = trashedAt;
      note.rev = this.store.nextRev();
    }
    for (const g of removed) this.store.groups.delete(groupKey(g));
    for (const note of hit) {
      this.emit({ kind: "note", change: "trashed", id: note.id, rev: note.rev });
    }
    for (const g of removed) this.emit({ kind: "group", change: "deleted", path: g });
    return { trashedAt, notes: hit.map((n) => this.summary(n)), groups: removed };
  }

  // ---- attachments ----

  async putBlob(
    noteId: string,
    name: string,
    data: Uint8Array,
    options: PutBlobOptions = {},
  ): Promise<BlobInfo> {
    this.assertOpen();
    this.assertBlobs();
    checkBlobName(name);
    if (!(data instanceof Uint8Array))
      throw new StorageError("invalid-input", "Data must be bytes.");
    const note = this.get(noteId);
    this.assertNotTrashed(note);
    const key = nameKey(name);
    const old = note.blobs.get(key);
    if (old && old.name !== name) {
      throw new StorageError("already-exists", "An attachment with this name exists.");
    }
    const blob: StoredBlob = {
      name,
      data: data.slice(),
      type: options.type ?? "",
      modifiedAt: this.now(),
      trashedAt: null,
    };
    note.blobs.set(key, blob);
    this.emit({ kind: "blob", change: "put", noteId: note.id, name });
    return blobInfo(blob);
  }

  async getBlob(noteId: string, name: string): Promise<Uint8Array> {
    this.assertOpen();
    this.assertBlobs();
    checkBlobName(name);
    const blob = this.get(noteId).blobs.get(nameKey(name));
    if (blob?.name !== name) throw new StorageError("not-found", "No such attachment.");
    return blob.data.slice();
  }

  async listBlobs(noteId: string, options: ListBlobsOptions = {}): Promise<BlobInfo[]> {
    this.assertOpen();
    this.assertBlobs();
    return [...this.get(noteId).blobs.values()]
      .filter((b) => b.trashedAt === null || options.includeTrashed === true)
      .map(blobInfo)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  async listAllBlobs(options: ListBlobsOptions = {}): Promise<NoteBlobInfo[]> {
    this.assertOpen();
    this.assertBlobs();
    const out: NoteBlobInfo[] = [];
    for (const [id, note] of this.store.notes) {
      for (const b of note.blobs.values()) {
        if (b.trashedAt === null || options.includeTrashed === true)
          out.push({ ...blobInfo(b), noteId: id });
      }
    }
    return out.sort(
      (a, b) =>
        (a.noteId < b.noteId ? -1 : a.noteId > b.noteId ? 1 : 0) ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
  }

  async trashBlob(noteId: string, name: string): Promise<BlobInfo> {
    return this.setBlobTrashed(noteId, name, true);
  }

  async restoreBlob(noteId: string, name: string): Promise<BlobInfo> {
    return this.setBlobTrashed(noteId, name, false);
  }

  private setBlobTrashed(noteId: string, name: string, trash: boolean): BlobInfo {
    this.assertOpen();
    this.assertBlobs();
    checkBlobName(name);
    const note = this.get(noteId);
    const blob = note.blobs.get(nameKey(name));
    if (blob?.name !== name) throw new StorageError("not-found", "No such attachment.");
    if ((blob.trashedAt !== null) !== trash) {
      blob.trashedAt = trash ? this.now() : null;
      this.emit({
        kind: "blob",
        change: trash ? "trashed" : "restored",
        noteId: note.id,
        name,
      });
    }
    return blobInfo(blob);
  }

  // ---- vault files ----

  async readVaultFile(name: VaultFileName): Promise<VaultFileRecord> {
    this.assertOpen();
    this.assertVaultFiles();
    const key = checkVaultFileName(name);
    const file = this.store.vaultFiles.get(key);
    if (!file) throw new StorageError("not-found", "No such vault file.");
    return vaultRecord(key, file);
  }

  async writeVaultFile(
    name: VaultFileName,
    text: string,
    options: VaultFileWriteOptions,
  ): Promise<VaultFileRecord> {
    this.assertOpen();
    this.assertVaultFiles();
    const key = checkVaultFileName(name);
    checkText(text);
    const expected = (options as { expectedRev?: string | null } | undefined)?.expectedRev;
    if (expected !== null && typeof expected !== "string") {
      throw new StorageError("invalid-input", "writeVaultFile needs expectedRev (a rev or null).");
    }
    const old = this.store.vaultFiles.get(key);
    if ((old?.rev ?? null) !== expected) {
      throw new StorageError(
        "conflict",
        "The vault file changed since it was read.",
        old?.rev ?? null,
      );
    }
    if (old?.text === text) return vaultRecord(key, old);
    const file: StoredVaultFile = { text, rev: this.store.nextRev(), modifiedAt: this.now() };
    this.store.vaultFiles.set(key, file);
    this.emit({ kind: "vault-file", change: "written", name: key, rev: file.rev });
    return vaultRecord(key, file);
  }

  async listVaultFiles(dir: VaultFileDir): Promise<VaultFileRecord[]> {
    this.assertOpen();
    this.assertVaultFiles();
    const d = checkVaultFileDir(dir);
    if (d === "skills-removed") {
      return [...this.store.vaultTrash]
        .sort((a, b) => b.at - a.at)
        .map((e) => ({ ...vaultRecord(e.name, e.file), modifiedAt: e.at }));
    }
    return [...this.store.vaultFiles.entries()]
      .filter(([name]) => name.startsWith(`${d}/`))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, f]) => vaultRecord(name, f));
  }

  async trashVaultFile(
    name: VaultFileName,
    options: { readonly expectedRev: Rev },
  ): Promise<VaultFileRecord> {
    this.assertOpen();
    this.assertVaultFiles();
    const key = checkFolderVaultFileName(name);
    const expected = (options as { expectedRev?: unknown } | undefined)?.expectedRev;
    if (typeof expected !== "string") {
      throw new StorageError("invalid-input", "trashVaultFile needs expectedRev (a rev).");
    }
    const old = this.store.vaultFiles.get(key);
    if (!old) throw new StorageError("not-found", "No such vault file.");
    if (old.rev !== expected) {
      throw new StorageError("conflict", "The vault file changed since it was read.", old.rev);
    }
    this.store.vaultFiles.delete(key);
    this.store.vaultTrash.push({ name: key, file: old, at: this.now() });
    this.emit({ kind: "vault-file", change: "written", name: key, rev: old.rev });
    return vaultRecord(key, old);
  }

  // ---- revisions ----

  async listRevisions(noteId: string): Promise<RevisionHistory> {
    this.assertOpen();
    this.assertRevisions();
    const note = this.get(noteId);
    return {
      revisions: note.revisions.map((r) => r.info).reverse(),
      pruned: [...note.pruned],
    };
  }

  async readRevision(noteId: string, revisionId: string): Promise<RevisionRecord> {
    this.assertOpen();
    this.assertRevisions();
    const rid = checkRevisionId(revisionId);
    const r = this.get(noteId).revisions.find((x) => x.info.id === rid);
    if (!r) throw new StorageError("not-found", "No such revision.");
    return { ...r.info, text: r.text };
  }

  async saveRevision(
    noteId: string,
    options: SaveRevisionOptions = {},
  ): Promise<SaveRevisionResult> {
    this.assertOpen();
    this.assertRevisions();
    checkRetention(options.retention);
    const authors = checkRevisionAuthors(options.authors);
    const reason: string = options.reason ?? "auto";
    if (reason !== "auto" && reason !== "manual" && reason !== "before-ai") {
      throw new StorageError("invalid-input", "A revision is saved as auto, manual or before-ai.");
    }
    const note = this.get(noteId);
    this.assertNotTrashed(note);
    const latest = note.revisions[note.revisions.length - 1];
    if (latest?.text === note.text) {
      return { revision: latest.info, created: false, pruned: [] };
    }
    const info = this.addRevision(note, reason, null, authors);
    const pruned = this.prune(note, options.retention, new Set([info.id]));
    this.appendLedger([
      { kind: "save", noteId: note.id, revId: info.id, contentSha256: contentHash(note.text) },
      ...pruneEvents(note.id, pruned),
    ]);
    this.emit({ kind: "revision", change: "saved", noteId: note.id, revisionIds: [info.id] });
    this.emitPruned(note, pruned);
    return { revision: info, created: true, pruned: pruned.map((r) => r.info) };
  }

  async restoreRevision(
    noteId: string,
    revisionId: string,
    options: RestoreRevisionOptions,
  ): Promise<RestoreRevisionResult> {
    this.assertOpen();
    this.assertRevisions();
    const rid = checkRevisionId(revisionId);
    checkRetention(options.retention);
    if (typeof (options as { expectedRev?: string } | undefined)?.expectedRev !== "string") {
      throw new StorageError("invalid-input", "restoreRevision needs expectedRev.");
    }
    const authors = checkRevisionAuthors(options.authors);
    const note = this.get(noteId);
    this.checkRev(note, options.expectedRev);
    this.assertNotTrashed(note);
    const source = note.revisions.find((x) => x.info.id === rid);
    if (!source) throw new StorageError("not-found", "No such revision.");
    if (source.text === note.text) {
      return {
        summary: this.summary(note),
        changed: false,
        before: null,
        restored: null,
        pruned: [],
      };
    }
    const latest = note.revisions[note.revisions.length - 1];
    const keptBefore = latest?.text === note.text ? latest.info : null;
    const replaced = note.text;
    const before = keptBefore ?? this.addRevision(note, "before-restore", null, authors);
    note.text = source.text;
    note.facts = freezeFacts(textFacts(source.text));
    this.touch(note);
    const restored = this.addRevision(note, "restore", rid, authors);
    const pruned = this.prune(note, options.retention, new Set([before.id, restored.id]));
    this.appendLedger([
      ...(keptBefore
        ? []
        : [
            {
              kind: "before-restore",
              noteId: note.id,
              revId: before.id,
              contentSha256: contentHash(replaced),
            } as const,
          ]),
      {
        kind: "restore",
        noteId: note.id,
        revId: restored.id,
        contentSha256: contentHash(source.text),
      },
      ...pruneEvents(note.id, pruned),
    ]);
    if (!keptBefore) {
      this.emit({ kind: "revision", change: "saved", noteId: note.id, revisionIds: [before.id] });
    }
    this.emit({ kind: "note", change: "updated", id: note.id, rev: note.rev });
    this.emit({ kind: "revision", change: "saved", noteId: note.id, revisionIds: [restored.id] });
    this.emitPruned(note, pruned);
    return {
      summary: this.summary(note),
      changed: true,
      before,
      restored,
      pruned: pruned.map((r) => r.info),
    };
  }

  // ---- history ledger ----

  async ledgerStatus(): Promise<LedgerStatus> {
    this.assertOpen();
    this.assertLedger();
    return this.ledgerState();
  }

  async setLedgerEnabled(enabled: boolean): Promise<LedgerStatus> {
    this.assertOpen();
    this.assertLedger();
    if (typeof enabled !== "boolean") {
      throw new StorageError("invalid-input", "setLedgerEnabled takes true or false.");
    }
    const ledger = this.store.ledger;
    if (!enabled) {
      if (ledger) ledger.enabled = false;
      return this.ledgerState();
    }
    if (ledger?.enabled) return this.ledgerState();
    // Everything below is synchronous: no other call runs between reading the revisions and appending.
    const notes = [...this.store.notes.values()];
    const revisions = notes.flatMap((n) =>
      n.revisions.map((r) => ({
        noteId: n.id,
        revId: r.info.id,
        at: r.info.at,
        contentSha256: contentHash(r.text),
      })),
    );
    const target: StoredLedger = ledger ?? newLedger(ulid(this.now()), this.now());
    const events = planLedgerCatchUp(target.lines, revisions);
    const next = appendLedgerLines(target.head, events, this.now());
    target.lines.push(...next.lines);
    target.head = next.head;
    target.enabled = true;
    this.store.ledger = target;
    return this.ledgerState();
  }

  async readLedger(): Promise<LedgerContents> {
    this.assertOpen();
    this.assertLedger();
    const ledger = this.store.ledger;
    if (!ledger) throw new StorageError("not-found", "No history ledger yet.");
    return { ledgerId: ledger.ledgerId, text: ledger.lines.map((l) => `${l}\n`).join("") };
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
    this.closed = true;
    this.listeners.clear();
    this.store.backends.delete(this);
  }

  /** @internal Delivers an event of `source` to this instance's listeners. */
  deliver(event: EventBody, source: MemoryBackend): void {
    const full = { ...event, origin: source === this ? "local" : "external" } as StorageEvent;
    for (const listener of [...this.listeners]) {
      try {
        listener(full);
      } catch {
        // A failing listener must not break the mutation or other listeners.
      }
    }
  }

  // ---- helpers ----

  private emit(event: EventBody): void {
    for (const backend of [...this.store.backends]) backend.deliver(event, this);
  }

  private summary(note: StoredNote): NoteSummary {
    return {
      id: note.id,
      rev: note.rev,
      group: note.group,
      size: note.facts.size,
      modifiedAt: note.modifiedAt,
      trashedAt: note.trashedAt,
      frontmatter: note.facts.frontmatter,
      metadata: note.facts.metadata,
      textId: note.facts.textId,
      readOnly: note.facts.readOnly,
      title: note.facts.title,
    };
  }

  private get(id: string): StoredNote {
    const note = this.store.notes.get(normalizeId(id));
    if (!note) throw new StorageError("not-found", "No such note.");
    return note;
  }

  private checkRev(note: StoredNote, expectedRev: Rev | undefined): void {
    if (expectedRev !== undefined && expectedRev !== note.rev) {
      throw new StorageError("conflict", "The note changed since it was read.", note.rev);
    }
  }

  private assertNotTrashed(note: StoredNote): void {
    if (note.trashedAt !== null) throw new StorageError("trashed", "The note is in the trash.");
  }

  private touch(note: StoredNote): void {
    note.rev = this.store.nextRev();
    note.modifiedAt = this.now();
  }

  /** Ancestors-first list of the paths of `group` that do not exist yet; throws on a spelling clash. */
  private planGroups(group: GroupPath): GroupPath[] {
    if (group === "") return [];
    const segments = group.split("/");
    const missing: GroupPath[] = [];
    for (let i = 1; i <= segments.length; i++) {
      const path = segments.slice(0, i).join("/");
      const existing = this.store.groups.get(groupKey(path));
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

  private ensureGroups(group: GroupPath): GroupPath[] {
    const missing = this.planGroups(group);
    for (const path of missing) this.store.groups.set(groupKey(path), path);
    return missing;
  }

  private resolveSpelling(group: GroupPath): GroupPath {
    if (group === "") return group;
    const segments = group.split("/");
    let resolved = "";
    for (const segment of segments) {
      const candidate = resolved === "" ? segment : `${resolved}/${segment}`;
      resolved = this.store.groups.get(groupKey(candidate)) ?? candidate;
    }
    return resolved;
  }

  /** Appends a snapshot of the note's current text. */
  private addRevision(
    note: StoredNote,
    reason: RevisionReason,
    restoredFrom: string | null,
    authors: readonly RevisionAuthor[] | undefined,
  ): RevisionInfo {
    const info: RevisionInfo = Object.freeze({
      id: this.store.nextRev(),
      noteId: note.id,
      at: this.now(),
      noteRev: note.rev,
      size: note.facts.size,
      reason,
      restoredFrom,
      ...(authors ? { authors } : {}),
    });
    note.revisions.push({ info, text: note.text });
    return info;
  }

  /** Applies `retention` (if given) and records what it removed. */
  private prune(
    note: StoredNote,
    retention: RetentionPolicy | undefined,
    protect: ReadonlySet<string>,
  ): StoredRevision[] {
    if (!retention) return [];
    const plan = planRetention(
      note.revisions.map((r) => r.info),
      this.now(),
      retention,
      protect,
    );
    if (plan.length === 0) return [];
    const gone = new Set(plan.map((p) => p.id));
    const pruned = note.revisions.filter((r) => gone.has(r.info.id));
    const keep = note.revisions.filter((r) => !gone.has(r.info.id));
    note.revisions.splice(0, note.revisions.length, ...keep);
    const record: PruneRecord = {
      at: this.now(),
      count: pruned.length,
      size: pruned.reduce((n, r) => n + r.info.size, 0),
    };
    note.pruned = [record, ...note.pruned].slice(0, PRUNE_LOG_LIMIT);
    return pruned;
  }

  private emitPruned(note: StoredNote, pruned: readonly StoredRevision[]): void {
    if (pruned.length === 0) return;
    this.emit({
      kind: "revision",
      change: "pruned",
      noteId: note.id,
      revisionIds: pruned.map((r) => r.info.id),
    });
  }

  private assertRevisions(): void {
    if (!this.capabilities.revisions)
      throw new StorageError("unsupported", "Revision history is not supported.");
  }

  private assertLedger(): void {
    if (this.capabilities.ledger !== true)
      throw new StorageError("unsupported", "The history ledger is not supported.");
  }

  private ledgerState(): LedgerStatus {
    const ledger = this.store.ledger;
    if (!ledger) return { enabled: false, ledgerId: null, head: null, headAt: null };
    const last = parseLedgerLine(ledger.lines[ledger.lines.length - 1] ?? "");
    return {
      enabled: ledger.enabled,
      ledgerId: ledger.ledgerId,
      head: ledger.head,
      headAt: typeof last === "string" ? null : last.atMs,
    };
  }

  /** Appends the lines of `events` while the ledger is on (in the same synchronous step as the change). */
  private appendLedger(events: readonly LedgerEvent[]): void {
    const ledger = this.store.ledger;
    if (!ledger?.enabled || events.length === 0) return;
    const next = appendLedgerLines(ledger.head, events, this.now());
    ledger.lines.push(...next.lines);
    ledger.head = next.head;
  }

  private assertVaultFiles(): void {
    if (!this.capabilities.vaultFiles)
      throw new StorageError("unsupported", "Vault files are not supported.");
  }

  private assertBlobs(): void {
    if (!this.capabilities.blobs)
      throw new StorageError("unsupported", "Attachments are not supported.");
  }

  private assertOpen(): void {
    if (this.closed) throw new StorageError("unavailable", "The storage is closed.");
  }
}

function newLedger(ledgerId: Ulid, now: EpochMs): StoredLedger {
  const line = genesisLine(ledgerId, now);
  return { ledgerId, enabled: false, lines: [line], head: { seq: 0, entryHash: entryHash(line) } };
}

function pruneEvents(noteId: Ulid, pruned: readonly StoredRevision[]): LedgerEvent[] {
  return pruned.map((r) => ({
    kind: "prune",
    noteId,
    revId: r.info.id,
    contentSha256: contentHash(r.text),
  }));
}
