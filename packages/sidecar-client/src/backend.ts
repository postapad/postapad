// `StorageBackend` over the sidecar protocol (docs/SIDECAR.md section 7).
// Pure TypeScript: the transport is injected, so the same class runs in the renderer (preload channel) and in
// Node tests (stdio).

import {
  StorageError,
  checkRevisionAuthors,
  isStorageError,
  textFacts,
  type BlobInfo,
  type CreateManyItem,
  type CreateManyOptions,
  type CreateManyResult,
  type CreateOptions,
  type GroupPath,
  type GroupTrashResult,
  type ListBlobsOptions,
  type NoteBlobInfo,
  type ListOptions,
  type MutationOptions,
  type NoteRecord,
  type NoteSummary,
  type PutBlobOptions,
  type RestoreRevisionOptions,
  type RestoreRevisionResult,
  type RevisionAuthor,
  type RevisionHistory,
  type RevisionRecord,
  type SaveRevisionOptions,
  type SaveRevisionResult,
  type StorageBackend,
  type StorageEvent,
  type StorageListener,
  type Unsubscribe,
  type VaultFileDir,
  type VaultFileName,
  type VaultFileRecord,
  type VaultFileWriteOptions,
  type WriteOptions,
} from "@postapad/core";
import { decodeBase64, encodeBase64 } from "./base64";
import { SidecarStorageError, isOutcomeUnknown, localError, toStorageError } from "./errors";
import { CallGate, type GateOptions } from "./gate";
import type { CancelSignal, SidecarLink } from "./link";
import type {
  ConnId,
  ForeignFile,
  ForeignRecord,
  HelloResult,
  MethodName,
  Methods,
  ParamsOf,
  SidecarCapabilities,
  SidecarLimits,
  VerifyReport,
} from "./protocol";
import { allStringsWellFormed } from "./protocol";

export interface SidecarBackendOptions {
  /** Called once by `close()`, e.g. to ask the host to `$close` this connection. */
  readonly onClose?: () => void | Promise<void>;
  /** Tuning of the in-flight limiter and the retry of `busy` answers (tests use a fast sleep). */
  readonly gate?: GateOptions;
}

export interface CancellableOptions {
  readonly signal?: CancelSignal;
  readonly onProgress?: (handled: number, total: number) => void;
}

function summaryOf(rec: NoteRecord): NoteSummary {
  return Object.fromEntries(
    Object.entries(rec).filter(([key]) => key !== "text"),
  ) as unknown as NoteSummary;
}

export class SidecarBackend implements StorageBackend {
  readonly capabilities: SidecarCapabilities;
  readonly limits: SidecarLimits;
  readonly vault: HelloResult["vault"];
  private readonly listeners = new Set<StorageListener>();
  private readonly unsubscribe: () => void;
  private closed = false;
  private readonly gate: CallGate;

  constructor(
    private readonly link: SidecarLink,
    readonly conn: ConnId,
    hello: HelloResult,
    private readonly options: SidecarBackendOptions = {},
  ) {
    this.capabilities = hello.capabilities;
    this.limits = hello.limits;
    this.vault = hello.vault;
    this.gate = new CallGate(hello.limits, options.gate);
    this.unsubscribe = link.subscribe(conn, (event) => {
      this.emit(event);
    });
  }

  private emit(event: StorageEvent): void {
    for (const l of [...this.listeners]) {
      try {
        l(event);
      } catch {
        // a listener's failure never reaches the sidecar or other listeners
      }
    }
  }

  private call<M extends MethodName>(
    method: M,
    params: Methods[M][0],
    options?: CancellableOptions,
  ): Promise<Methods[M][1]> {
    if (this.closed) return Promise.reject(localError("unavailable", "storage is closed"));
    return this.gate.run(method, () => {
      if (options?.signal?.aborted) {
        return Promise.reject(new SidecarStorageError("unavailable", "cancelled", "cancelled"));
      }
      return this.link.request(this.conn, method, params as ParamsOf<M>, options);
    });
  }

  // ---- notes ----

  list(options?: ListOptions): Promise<NoteSummary[]> {
    return this.call("list", options?.in === undefined ? {} : { in: options.in });
  }

  read(id: string): Promise<NoteRecord> {
    return this.call("read", { id });
  }

  async readMany(ids: readonly string[]): Promise<(NoteRecord | null)[]> {
    const out: (NoteRecord | null)[] = [];
    const max = this.limits.maxReadMany;
    for (let i = 0; i < ids.length; i += max) {
      out.push(...(await this.readChunk(ids.slice(i, i + max))));
    }
    return out;
  }

  /** One call; when the answer would not fit a frame, retry with half the ids. */
  private async readChunk(ids: readonly string[]): Promise<(NoteRecord | null)[]> {
    if (ids.length === 0) return [];
    try {
      return await this.call("readMany", { ids: [...ids] });
    } catch (error) {
      if (
        error instanceof SidecarStorageError &&
        error.wireCode === "too-large" &&
        ids.length > 1
      ) {
        const mid = Math.ceil(ids.length / 2);
        return [
          ...(await this.readChunk(ids.slice(0, mid))),
          ...(await this.readChunk(ids.slice(mid))),
        ];
      }
      throw error;
    }
  }

  async create(text: string, options?: CreateOptions): Promise<NoteSummary> {
    const generation = this.link.generation;
    const params = options?.group === undefined ? { text } : { text, group: options.group };
    try {
      return await this.call("create", params);
    } catch (error) {
      if (!isOutcomeUnknown(error)) throw error;
      // Unknown outcome: after the engine is back, a note with exactly this text means the create succeeded.
      await this.link.waitForRestart(generation);
      const id = textFacts(text).textId;
      if (id === null) throw error;
      let stored: NoteRecord;
      try {
        stored = await this.read(id);
      } catch (readError) {
        if (isStorageError(readError, "not-found")) return this.create(text, options);
        throw readError;
      }
      if (stored.text === text) return summaryOf(stored);
      throw new StorageError("already-exists", "a note with this id already exists");
    }
  }

  async createMany(
    items: readonly CreateManyItem[],
    options?: CreateManyOptions,
  ): Promise<CreateManyResult[]> {
    // An item whose text is not well-formed Unicode fails alone; the others are still sent.
    const sendable: CreateManyItem[] = [];
    const slots: (CreateManyResult | null)[] = items.map((item) => {
      if (allStringsWellFormed(item)) {
        sendable.push(item);
        return null;
      }
      return {
        ok: false,
        error: localError("invalid-input", "text is not well-formed Unicode"),
      };
    });
    const sent: CreateManyResult[] = [];
    const total = sendable.length;
    const max = this.limits.maxBatchItems;
    for (let start = 0; start < total; start += max) {
      const part = sendable
        .slice(start, start + max)
        .map((i) => (i.group === undefined ? { text: i.text } : { text: i.text, group: i.group }));
      const params: Methods["createMany"][0] = { items: part };
      if (options?.chunkSize !== undefined) {
        params.chunkSize = Math.min(1000, Math.max(1, Math.floor(options.chunkSize)));
      }
      const wire = await this.call("createMany", params, {
        onProgress: (handled) => {
          options?.onChunk?.(start + handled, total);
        },
      });
      for (const r of wire) {
        sent.push(
          r.ok ? { ok: true, note: r.note } : { ok: false, error: toStorageError(r.error) },
        );
      }
    }
    let next = 0;
    return slots.map(
      (slot) =>
        slot ?? sent[next++] ?? { ok: false, error: localError("unavailable", "missing result") },
    );
  }

  async write(id: string, text: string, options: WriteOptions): Promise<NoteSummary> {
    const generation = this.link.generation;
    try {
      return await this.call("write", { id, text, expectedRev: options.expectedRev });
    } catch (error) {
      if (!isOutcomeUnknown(error)) throw error;
      // Unknown outcome: read before anything else. Stored text equal to ours means the write happened;
      // an unchanged rev means nothing happened and the write is retried; anything else is a conflict.
      await this.link.waitForRestart(generation);
      const stored = await this.read(id);
      if (stored.text === text) return summaryOf(stored);
      if (stored.rev === options.expectedRev) return this.write(id, text, options);
      throw new StorageError("conflict", "the note changed", stored.rev);
    }
  }

  move(id: string, group: GroupPath, options?: MutationOptions): Promise<NoteSummary> {
    return this.call("move", withRev({ id, group }, options));
  }
  trash(id: string, options?: MutationOptions): Promise<NoteSummary> {
    return this.call("trash", withRev({ id }, options));
  }
  restore(id: string, options?: MutationOptions): Promise<NoteSummary> {
    return this.call("restore", withRev({ id }, options));
  }
  async purge(id: string, options?: MutationOptions): Promise<void> {
    await this.call("purge", withRev({ id }, options));
  }

  // ---- groups ----

  listGroups(): Promise<GroupPath[]> {
    return this.call("listGroups", {});
  }
  async createGroup(path: GroupPath): Promise<void> {
    await this.call("createGroup", { path });
  }
  async renameGroup(from: GroupPath, to: GroupPath): Promise<void> {
    await this.call("renameGroup", { from, to });
  }
  async deleteGroup(path: GroupPath): Promise<void> {
    await this.call("deleteGroup", { path });
  }
  trashGroup(path: GroupPath): Promise<GroupTrashResult> {
    return this.call("trashGroup", { path });
  }

  // ---- attachments ----

  putBlob(
    noteId: string,
    name: string,
    data: Uint8Array,
    options?: PutBlobOptions,
  ): Promise<BlobInfo> {
    // Encoded now, before control returns to the caller: later changes to `data` have no effect.
    const bytes = encodeBase64(data);
    const params: Methods["putBlob"][0] = { noteId, name, bytes };
    if (options?.type !== undefined) params.type = options.type;
    return this.call("putBlob", params);
  }
  async getBlob(noteId: string, name: string): Promise<Uint8Array> {
    const { bytes } = await this.call("getBlob", { noteId, name });
    const decoded = decodeBase64(bytes);
    if (decoded === null)
      throw localError("unavailable", "the storage engine sent invalid attachment data");
    return decoded;
  }
  listBlobs(noteId: string, options?: ListBlobsOptions): Promise<BlobInfo[]> {
    return this.call(
      "listBlobs",
      options?.includeTrashed === undefined
        ? { noteId }
        : { noteId, includeTrashed: options.includeTrashed },
    );
  }
  listAllBlobs(options?: ListBlobsOptions): Promise<NoteBlobInfo[]> {
    return this.call(
      "listAllBlobs",
      options?.includeTrashed === undefined ? {} : { includeTrashed: options.includeTrashed },
    );
  }
  trashBlob(noteId: string, name: string): Promise<BlobInfo> {
    return this.call("trashBlob", { noteId, name });
  }
  restoreBlob(noteId: string, name: string): Promise<BlobInfo> {
    return this.call("restoreBlob", { noteId, name });
  }

  // ---- vault files ----

  readVaultFile(name: VaultFileName): Promise<VaultFileRecord> {
    return this.call("readVaultFile", { name });
  }
  writeVaultFile(
    name: VaultFileName,
    text: string,
    options: VaultFileWriteOptions,
  ): Promise<VaultFileRecord> {
    return this.call("writeVaultFile", { name, text, expectedRev: options.expectedRev });
  }

  listVaultFiles(dir: VaultFileDir): Promise<VaultFileRecord[]> {
    return this.call("listVaultFiles", { dir });
  }
  trashVaultFile(
    name: VaultFileName,
    options: { readonly expectedRev: string },
  ): Promise<VaultFileRecord> {
    return this.call("trashVaultFile", { name, expectedRev: options.expectedRev });
  }

  // ---- revisions ----

  async listRevisions(noteId: string): Promise<RevisionHistory> {
    const h = await this.call("listRevisions", { noteId });
    // Fixed key order: the wire object's order is not part of the protocol.
    return { revisions: h.revisions, pruned: h.pruned };
  }
  readRevision(noteId: string, revisionId: string): Promise<RevisionRecord> {
    return this.call("readRevision", { noteId, revisionId });
  }
  async saveRevision(noteId: string, options?: SaveRevisionOptions): Promise<SaveRevisionResult> {
    const params: Methods["saveRevision"][0] = { noteId };
    if (options?.reason !== undefined) params.reason = this.reasonToSend(options.reason);
    if (options?.retention !== undefined) params.retention = options.retention;
    const authors = this.authorsToSend(options?.authors);
    if (authors !== undefined) params.authors = authors;
    return await this.call("saveRevision", params);
  }
  async restoreRevision(
    noteId: string,
    revisionId: string,
    options: RestoreRevisionOptions,
  ): Promise<RestoreRevisionResult> {
    const params: Methods["restoreRevision"][0] = {
      noteId,
      revisionId,
      expectedRev: options.expectedRev,
    };
    if (options.retention !== undefined) params.retention = options.retention;
    const authors = this.authorsToSend(options.authors);
    if (authors !== undefined) params.authors = authors;
    return await this.call("restoreRevision", params);
  }

  /**
   * A revision reason to put on the wire: `before-ai` only to a sidecar that lists `revisionBeforeAi`. An older one
   * rejects that value, so it gets `manual`, which retention keeps the same way.
   */
  private reasonToSend(
    reason: NonNullable<SaveRevisionOptions["reason"]>,
  ): NonNullable<SaveRevisionOptions["reason"]> {
    return reason === "before-ai" && this.capabilities.revisionBeforeAi !== true
      ? "manual"
      : reason;
  }

  /**
   * Revision authors to put on the wire: checked here (`invalid-input` whatever the sidecar), then sent only to a
   * sidecar that lists `revisionAuthors`. An older one rejects unknown params, so its revisions get no authors.
   */
  private authorsToSend(
    authors: readonly RevisionAuthor[] | undefined,
  ): readonly RevisionAuthor[] | undefined {
    const checked = checkRevisionAuthors(authors);
    return checked && this.capabilities.revisionAuthors === true ? checked : undefined;
  }

  // ---- desktop-only calls (not part of StorageBackend) ----

  verify(options?: CancellableOptions): Promise<VerifyReport> {
    return this.call("verify", {}, options);
  }
  /** `null` = no prefilter: search everything. Needs capability `textSearch`. */
  async searchCandidates(text: string, options?: CancellableOptions): Promise<string[] | null> {
    return (await this.call("searchCandidates", { text }, options)).ids;
  }
  listForeign(options?: CancellableOptions): Promise<ForeignFile[]> {
    return this.call("listForeign", {}, options);
  }
  readForeign(path: string): Promise<ForeignRecord> {
    return this.call("readForeign", { path });
  }
  adoptForeign(path: string, text: string, expectedRev: string): Promise<NoteSummary> {
    return this.call("adoptForeign", { path, text, expectedRev });
  }
  /** The set or content of foreign files changed; run `listForeign` again if they are shown. */
  onForeignChanged(listener: () => void): Unsubscribe {
    return this.link.onForeignChanged(listener);
  }

  // ---- events and lifecycle ----

  watch(listener: StorageListener): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.listeners.clear();
    await this.options.onClose?.();
  }
}

function withRev<T extends object>(
  params: T,
  options: MutationOptions | undefined,
): T & { expectedRev?: string } {
  return options?.expectedRev === undefined
    ? params
    : { ...params, expectedRev: options.expectedRev };
}
