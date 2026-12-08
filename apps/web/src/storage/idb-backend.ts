// IndexedDB `StorageBackend` (docs/STORAGE.md). Note summaries and note texts are kept apart so a
// listing never reads texts: the exact text of each note is one row of `texts`; its summary sits in
// a bucket row of `summaries` (all notes in, or all outside, the trash whose id ends in the same
// character). Both are always written in the same transaction. Groups have their own store,
// attachment bytes go to OPFS (IndexedDB ArrayBuffer rows as fallback). Every check runs inside the
// same IndexedDB transaction as the write that depends on it, so concurrent writers (also from
// other tabs) cannot interleave between check and write. `MemoryBackend` in core is the
// behavioural reference.
//
// Why buckets: each row read has a fixed cost that dominates small rows. In Chromium, 10k per-note
// summary rows took ~200 ms to list, 1024 buckets ~45 ms, 32 buckets ~10 ms. With at most 32 rows
// per trash state, a write rewrites about 1/32 of the summaries (~100 KB at 10k notes).
//
// Schema versions (an upgrade runs in the version-change transaction: all or nothing):
//   1  `notes`: one row per note with the summary fields and the text.
//   2  `texts` (exact text per note) + `summaries` (summary rows, which gained `title`,
//      NoteSummary.title, in buckets keyed by trash state + id suffix). The upgrade moves every
//      v1 row, then drops `notes`; revs, times, groups, trash state and texts are unchanged.
//   3  adds `revisions` (revision info rows) and `revisionTexts` (their exact texts), both keyed by
//      [note id, sequence number]; per-note pruning records are `meta` rows `revlog:<note id>`. Nothing else changes.
//   Revision rows later gained an optional `authors` field (no version change: rows without it read as "unknown").
//   The `meta` row `parser` (no version change) holds the PARSER_VERSION the summaries were derived with. Opening a
//   database whose row is missing or different derives every summary again from its text, in one transaction, and
//   then writes the row: summaries cache parser output (title, metadata), which a parser change can change.
//   4  adds `ledger`: the history ledger of this device (docs/LEDGER.md 4.2), one row per line keyed by `seq`; its
//      id and on/off state are the `meta` row `ledger`. Nothing else changes.

import {
  StorageError,
  storageChannelName,
  isStorageError,
  checkBlobName,
  checkGroupPath,
  checkText,
  checkFolderVaultFileName,
  checkVaultFileDir,
  checkVaultFileName,
  groupKey,
  appendLedgerLines,
  checkRetention,
  checkRevisionAuthors,
  checkRevisionId,
  contentHash,
  entryHash,
  genesisLine,
  isInGroup,
  parseLedgerLine,
  planLedgerCatchUp,
  nameKey,
  normalizeId,
  planRetention,
  PARSER_VERSION,
  PRUNE_LOG_LIMIT,
  textFacts,
  ulid,
  utf8Length,
  type BlobInfo,
  type ListBlobsOptions,
  type NoteBlobInfo,
  type CreateManyItem,
  type CreateManyOptions,
  type CreateManyResult,
  type CreateOptions,
  type EpochMs,
  type GroupPath,
  type GroupTrashResult,
  type LedgerContents,
  type LedgerEvent,
  type LedgerHead,
  type LedgerStatus,
  type ListOptions,
  type MutationOptions,
  type NoteRecord,
  type NoteSummary,
  type PruneRecord,
  type PutBlobOptions,
  type RestoreRevisionOptions,
  type RestoreRevisionResult,
  type RetentionPolicy,
  type Rev,
  type RevisionAuthor,
  type RevisionHistory,
  type RevisionInfo,
  type RevisionReason,
  type RevisionRecord,
  type SaveRevisionOptions,
  type SaveRevisionResult,
  type StorageBackend,
  type StorageCapabilities,
  type StorageEvent,
  type StorageListener,
  type TextFacts,
  type Ulid,
  type Unsubscribe,
  type VaultFileDir,
  type VaultFileName,
  type VaultFileRecord,
  type VaultFileWriteOptions,
  type WriteOptions,
} from "@postapad/core";
import { names } from "../profiles/active";
import { deleteOpfsBlobStore, openOpfsBlobStore, type FileBlobStore } from "./blob-store";
import {
  sweepOrphanFiles,
  type SweepOptions,
  type SweepReferences,
  type SweepResult,
} from "./blob-sweep";
import {
  FinishedTransaction,
  InactiveTransaction,
  isFinishedTransaction,
  isInactiveTransaction,
  WritePlan,
} from "./idb-writes";

/** Prefix of every database this module creates (origin-shared names start with `postapad`). */
export const DB_PREFIX = "postapad-";

/** Current schema version; see the header comment. */
export const DB_VERSION = 4;

/** Summary of a note (inside a `summaries` bucket). The text is in `texts` under the same id. */
interface NoteRow extends TextFacts {
  readonly id: string;
  readonly group: GroupPath;
  readonly rev: Rev;
  readonly modifiedAt: EpochMs;
  readonly trashedAt: EpochMs | null;
}

/**
 * A `summaries` row: the summaries of the notes outside the trash (`b` = `n` + suffix) or in the trash
 * (`t` + suffix) whose id ends in that character. Never stored empty.
 */
interface BucketRow {
  readonly b: string;
  readonly notes: Record<string, NoteRow>;
}

/** Bucket key prefix of the notes outside (`n`) and inside (`t`) the trash. */
const LIVE = "n";
const TRASH = "t";

/** Bucket of a summary row: trash state + the last character of the (upper-case) id. */
const bucketOf = (row: Pick<NoteRow, "id" | "trashedAt">): string =>
  (row.trashedAt === null ? LIVE : TRASH) + row.id.slice(-1);

/** Key range of every bucket with the given prefix. */
const bucketsWith = (prefix: string): IDBKeyRange => IDBKeyRange.bound(prefix, prefix + "\uffff");

/** A version 1 `notes` row. */
interface V1NoteRow extends Omit<NoteRow, "title"> {
  readonly text: string;
}

/** Exact text of a note (store `texts`). */
interface TextRow {
  readonly id: string;
  readonly text: string;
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
  /** When the attachment went to the trash; absent or `null` for one in use. */
  readonly trashedAt?: EpochMs | null;
}

interface MetaRow {
  readonly k: string;
  readonly n: number;
}

/** `meta` row with the parser version of the stored summaries (see the header comment). */
const PARSER_KEY = "parser";

/** A vault file (`.postapad/<name>`), kept in the `meta` store under `vault:<name>`. */
interface VaultFileRow {
  readonly k: string;
  readonly text: string;
  readonly rev: Rev;
  readonly modifiedAt: EpochMs;
}

const vaultKey = (name: VaultFileName): string => `vault:${name}`;

/** A revision without its text (store `revisions`, key [noteId, seq]). Its id is `String(seq)`. */
interface RevisionRow {
  readonly noteId: string;
  readonly seq: number;
  readonly at: EpochMs;
  readonly noteRev: Rev;
  readonly size: number;
  readonly reason: RevisionReason;
  readonly restoredFrom: string | null;
  /** Absent on rows without authors (and on every row written before the field existed). */
  readonly authors?: readonly RevisionAuthor[];
}

/** The exact text of a revision (store `revisionTexts`, same key as its `revisions` row). */
interface RevisionTextRow {
  readonly noteId: string;
  readonly seq: number;
  readonly text: string;
}

/** Pruning records of a note, newest first (`meta` row `revlog:<note id>`). */
interface PruneLogRow {
  readonly k: string;
  readonly log: readonly PruneRecord[];
}

const pruneLogKey = (noteId: string): string => `revlog:${noteId}`;

/** One line of the history ledger (store `ledger`, key `seq`), without its LF. */
interface LedgerRow {
  readonly seq: number;
  readonly line: string;
}

const LEDGER_CONFIG_KEY = "ledger";

/** The ledger's id and on/off state (`meta` row `ledger`). Absent until the ledger is first turned on. */
interface LedgerConfigRow {
  readonly k: typeof LEDGER_CONFIG_KEY;
  readonly ledgerId: Ulid;
  readonly enabled: boolean;
}

/** Where an enabled ledger continues: its id and the head after the lines this body staged. */
interface LedgerTail {
  readonly ledgerId: Ulid;
  head: LedgerHead;
}

/** A thrown value as an Error (IndexedDB throws DOMExceptions, which are Errors: passed on unchanged). */
const asError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

/** Key counted by `Tx`'s keep-alive request (no store has it; any valid key would do). */
const KEEP_ALIVE_KEY = "\u0000keep-alive";

/** Every revision key of a note. */
const revisionsOf = (noteId: string): IDBKeyRange =>
  IDBKeyRange.bound([noteId, -Infinity], [noteId, Infinity]);

/** The sequence number behind a revision id, or `null` when no revision can have this id. */
function revisionSeq(id: string): number | null {
  if (!/^[1-9][0-9]*$/.test(id)) return null;
  const n = Number(id);
  return Number.isSafeInteger(n) ? n : null;
}

function revisionInfo(row: RevisionRow): RevisionInfo {
  return {
    id: String(row.seq),
    noteId: row.noteId as Ulid,
    at: row.at,
    noteRev: row.noteRev,
    size: row.size,
    reason: row.reason,
    restoredFrom: row.restoredFrom,
    ...(Array.isArray(row.authors) && row.authors.length > 0 ? { authors: row.authors } : {}),
  };
}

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

type StoreName =
  "summaries" | "texts" | "groups" | "blobs" | "meta" | "revisions" | "revisionTexts" | "ledger";

/** What `IdbBackend.prune` works from (read before the body stages anything). */
interface PruneInput {
  readonly retention: RetentionPolicy;
  readonly revisions: readonly RevisionInfo[];
  readonly log: readonly PruneRecord[];
  /** Content hash per `<note id> <revision id>`, read only while the ledger is on (for the `prune` lines). */
  readonly hashes: ReadonlyMap<string, string> | null;
}

/** The stores a revision change touches. */
const REVISION_STORES: StoreName[] = [
  "summaries",
  "texts",
  "revisions",
  "revisionTexts",
  "meta",
  "ledger",
];
type WithoutOrigin<E> = E extends unknown ? Omit<E, "origin"> : never;
type EventBody = WithoutOrigin<StorageEvent>;

interface Message {
  readonly db: string;
  readonly from: string;
  readonly events: readonly EventBody[];
}

export type BlobPlacement = "auto" | "idb";

export interface IdbBackendOptions {
  /** Database name; must start with `postapad-`. Default: the active profile's database. */
  readonly name?: string;
  /** Clock for `modifiedAt` / `trashedAt` (default `Date.now`). */
  readonly now?: () => EpochMs;
  /** `auto` (default): OPFS when it works, else IndexedDB. `idb`: always IndexedDB rows. */
  readonly blobs?: BlobPlacement;
  /** Called after the database was closed because another tab upgrades or deletes it. */
  readonly onVersionChange?: () => void;
  /**
   * The open waits because another tab still holds an older connection (it is asked to close it). Called once
   * per wait; the open then continues by itself, so a successful open ends the wait.
   */
  readonly onBlocked?: () => void;
}

/** Notes per transaction at most; a chunk is also one set of events and one rewrite of each summary bucket. */
const CREATE_MANY_MAX_CHUNK = 500;

function asStorageError(error: unknown): StorageError {
  const mapped = mapError(error);
  return mapped instanceof StorageError
    ? mapped
    : new StorageError("unavailable", mapped instanceof Error ? mapped.message : "Storage failed.");
}

function mapError(error: unknown): unknown {
  if (error instanceof StorageError) return error;
  if (error instanceof FinishedTransaction) {
    return new StorageError("unavailable", "The storage cannot be reached.");
  }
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

/**
 * `open` found a database of a newer schema version than this app knows (a newer app version upgraded it, and
 * this tab runs an older, e.g. cached, build). The data is fine; this build must not touch it: reload.
 */
export class NewerDatabaseError extends StorageError {
  constructor() {
    super("unavailable", "The database was upgraded by a newer app version.");
  }
}

/**
 * `open` failed because the browser's storage quota is used up (typically while upgrading the database). The
 * rolled-back older database and its notes are intact; they just cannot be opened until space is freed.
 */
export class StorageFullError extends StorageError {
  constructor() {
    super("unavailable", "The browser storage is full; the database could not be opened.");
  }
}

/** The kinds of failure `IdbBackend.open` reports: see `classifyOpenError`. */
export type OpenFailure = "newer-version" | "storage-full" | "other";

/**
 * Sorts an error from opening the database. A failed upgrade can surface as the request error itself or only as
 * the error of the aborted version-change transaction, so both are looked at.
 */
export function classifyOpenError(error: unknown, transactionError?: unknown): OpenFailure {
  const nameOf = (e: unknown) => (e as { name?: unknown } | null)?.name;
  if (nameOf(error) === "VersionError") return "newer-version";
  if (nameOf(error) === "QuotaExceededError" || nameOf(transactionError) === "QuotaExceededError")
    return "storage-full";
  return "other";
}

/** A summary row without its text row: never written that way; report it instead of inventing a text. */
function missingText(): StorageError {
  return new StorageError("unavailable", "The note text is missing from the database.");
}

/** `record[key]` when it is an own property. */
function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function blobInfo(row: BlobRow): BlobInfo {
  return {
    name: row.name,
    size: row.size,
    type: row.type,
    modifiedAt: row.modifiedAt,
    trashedAt: row.trashedAt ?? null,
  };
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
    title: row.title,
  };
}

/** Creates the stores of the current schema, or upgrades older ones in place (one transaction). */
function upgradeSchema(db: IDBDatabase, tx: IDBTransaction, oldVersion: number): void {
  if (oldVersion < 1) {
    db.createObjectStore("groups", { keyPath: "key" });
    const blobs = db.createObjectStore("blobs", { keyPath: ["noteId", "key"] });
    blobs.createIndex("noteId", "noteId");
    db.createObjectStore("meta", { keyPath: "k" });
  }
  if (oldVersion < 2) {
    const texts = db.createObjectStore("texts", { keyPath: "id" });
    const summaries = db.createObjectStore("summaries", { keyPath: "b" });
    if (oldVersion >= 1) moveVersion1(db, tx, texts, summaries);
  }
  if (oldVersion < 3) {
    db.createObjectStore("revisions", { keyPath: ["noteId", "seq"] });
    db.createObjectStore("revisionTexts", { keyPath: ["noteId", "seq"] });
  }
  if (oldVersion < 4) db.createObjectStore("ledger", { keyPath: "seq" });
}

/**
 * Moves every version 1 row: its text to `texts`, its summary (plus the new `title`) into its bucket; then drops the
 * old store. All in the version-change transaction: a failure aborts the upgrade and leaves version 1.
 */
function moveVersion1(
  db: IDBDatabase,
  tx: IDBTransaction,
  texts: IDBObjectStore,
  summaries: IDBObjectStore,
): void {
  const buckets = new Map<string, Record<string, NoteRow>>();
  const cursor = tx.objectStore("notes").openCursor();
  cursor.onsuccess = () => {
    const c = cursor.result;
    if (c) {
      const { text, ...rest } = c.value as V1NoteRow;
      texts.put({ id: rest.id, text } satisfies TextRow);
      const b = bucketOf(rest);
      const bucket = buckets.get(b) ?? {};
      bucket[rest.id] = { ...rest, title: textFacts(text).title };
      buckets.set(b, bucket);
      c.continue();
      return;
    }
    for (const [b, notes] of buckets) summaries.put({ b, notes } satisfies BucketRow);
    db.deleteObjectStore("notes");
  };
}

/**
 * The open transaction handed to a body. Reads are requests (await them); writes are only staged (`put`, `delete`,
 * `putNote`, `deleteNote`, `nextRev`) and reach IndexedDB together in `finish` after the body returned, so the
 * transaction can never end between two of them (idb-writes.ts). A body therefore never reads what it wrote:
 * summaries, groups (the caller's map) and the rev counter are kept here in memory, and reading a store after a
 * write to it was staged is refused as a programming error.
 *
 * The transaction is kept alive while the body runs. A body's code runs in promise continuations, which a browser
 * normally runs right after the request's event handler, while the transaction is still active. WebKit can hold
 * them back until later (while `window.open` runs, for example); with nothing pending, the transaction would end in
 * between. So after each event (and after the continuations that did run) `afterEvent` checks: when the body is
 * not done and has no request pending, its continuation was held back, and one cheap request (`count` of a key no
 * store uses) keeps the transaction alive, re-issued from its own event until the body moves on. Code that runs
 * while the transaction is alive but not active cannot issue a request; that request (or the writes) waits and is
 * issued from the next event, where the transaction is active. So no body depends on when its continuations run:
 * nothing is retried, nothing ends early. Await only these requests in a body (anything else would keep the
 * transaction open while it waits).
 */
class Tx {
  /** Buckets read in this transaction; changes are made to these objects and written by `finish`. */
  private readonly buckets = new Map<string, Promise<BucketRow>>();
  /** Buckets changed by `putNote` / `deleteNote`. */
  private readonly dirty = new Map<string, BucketRow>();
  private readonly plan = new WritePlan();
  /** The stored rev counter (read once per transaction) and the highest rev this body handed out. */
  private revBase: Promise<number> | undefined;
  private revTop: number | undefined;
  /** Requests (or the writes) that found the transaction inactive; issued from the next event. */
  private readonly waiting: (() => void)[] = [];
  /** Requests issued for the body that may still be pending (a cursor is pending again after `continue`). */
  private readonly issued = new Set<IDBRequest>();
  private bodyDone = false;

  constructor(private readonly tx: IDBTransaction) {}

  /**
   * Runs during a request's event, after the listener that settled the body's promise and the continuations the
   * browser ran right after it: the transaction is active here.
   */
  private afterEvent(): void {
    for (const issue of this.waiting.splice(0)) issue();
    if (this.bodyDone) return;
    for (const request of this.issued)
      if (request.readyState === "done") this.issued.delete(request);
    if (this.issued.size > 0) return; // the body waits for a request: the transaction stays alive anyway
    try {
      const keep = this.tx.objectStore(this.tx.objectStoreNames[0]!).count(KEEP_ALIVE_KEY);
      keep.onsuccess = () => this.afterEvent();
      keep.onerror = () => undefined; // only after an abort, which the runner reports
    } catch {
      // The transaction is aborting; the runner reports that.
    }
  }

  /**
   * Issues a request now, or (when the transaction is alive but not active) from the next event. `wire` attaches
   * the handlers that settle the returned promise.
   */
  private request<R>(
    make: () => IDBRequest,
    wire: (
      request: IDBRequest,
      resolve: (value: R) => void,
      reject: (error: unknown) => void,
    ) => void,
  ): Promise<R> {
    return new Promise<R>((resolve, reject) => {
      const start = (): void => {
        const request = make();
        wire(request, resolve, reject);
        // Added after `wire`'s handler, so it runs after that handler and the continuations it released.
        request.addEventListener("success", () => this.afterEvent());
        this.issued.add(request);
      };
      try {
        start();
      } catch (error) {
        if (isInactiveTransaction(error) && !this.bodyDone) {
          this.waiting.push(() => {
            try {
              start();
            } catch (e) {
              reject(asError(e));
            }
          });
        } else reject(asError(error));
      }
    });
  }

  /** A request whose promise settles with its result. */
  private ask<T>(make: () => IDBRequest): Promise<T> {
    return this.request<T>(make, (request, resolve, reject) => {
      request.onsuccess = () => resolve(request.result as T);
      request.onerror = () =>
        reject(request.error ?? new DOMException("The request failed.", "UnknownError"));
    });
  }

  /** True once a write reached IndexedDB (the body must not run again). */
  get writesStarted(): boolean {
    return this.plan.started;
  }

  get<T>(store: StoreName, key: IDBValidKey): Promise<T | undefined> {
    this.assertUnwritten(store);
    return this.ask<T | undefined>(() => this.tx.objectStore(store).get(key));
  }
  all<T>(store: StoreName, range?: IDBKeyRange): Promise<T[]> {
    this.assertUnwritten(store);
    return this.ask<T[]>(() => this.tx.objectStore(store).getAll(range));
  }
  blobsOf(noteId: string): Promise<BlobRow[]> {
    this.assertUnwritten("blobs");
    return this.ask<BlobRow[]>(() =>
      this.tx.objectStore("blobs").index("noteId").getAll(IDBKeyRange.only(noteId)),
    );
  }
  /**
   * `<note id>/<file>` of every attachment kept in OPFS (read row by row: rows in IndexedDB can be large) and the
   * id of every note (the keys of `texts`: every note has exactly one text row, in or out of the trash).
   */
  async sweepReferences(): Promise<SweepReferences> {
    this.assertUnwritten("texts");
    this.assertUnwritten("blobs");
    const keys = this.ask<IDBValidKey[]>(() => this.tx.objectStore("texts").getAllKeys());
    const files = this.request<Set<string>>(
      () => this.tx.objectStore("blobs").openCursor(),
      (request, resolve, reject) => {
        const refs = new Set<string>();
        request.onerror = () =>
          reject(request.error ?? new DOMException("The request failed.", "UnknownError"));
        request.onsuccess = () => {
          const cursor = (request as IDBRequest<IDBCursorWithValue | null>).result;
          if (!cursor) {
            resolve(refs);
            return;
          }
          const row = cursor.value as BlobRow;
          if (row.file !== null) refs.add(`${row.noteId}/${row.file}`);
          cursor.continue(); // inside the request's event: the transaction is active
        };
      },
    );
    const [notes, refs] = await Promise.all([keys, files]);
    return { files: refs, notes: new Set(notes.map(String)) };
  }
  /** The facts of every attachment row, read row by row (rows in IndexedDB can be large) and not kept whole. */
  blobInfos(): Promise<NoteBlobInfo[]> {
    this.assertUnwritten("blobs");
    return this.request<NoteBlobInfo[]>(
      () => this.tx.objectStore("blobs").openCursor(),
      (request, resolve, reject) => {
        const out: NoteBlobInfo[] = [];
        request.onerror = () =>
          reject(request.error ?? new DOMException("The request failed.", "UnknownError"));
        request.onsuccess = () => {
          const cursor = (request as IDBRequest<IDBCursorWithValue | null>).result;
          if (!cursor) {
            resolve(out);
            return;
          }
          const row = cursor.value as BlobRow;
          out.push({ ...blobInfo(row), noteId: row.noteId });
          cursor.continue();
        };
      },
    );
  }
  /** Stages a row write. Summary rows go through `putNote` / `deleteNote`, the rev counter through `nextRev`. */
  put(store: Exclude<StoreName, "summaries">, value: unknown): void {
    this.plan.put(store, value);
  }
  /** Stages a row (or key range) removal. */
  delete(store: Exclude<StoreName, "summaries">, key: IDBValidKey | IDBKeyRange): void {
    this.plan.delete(store, key);
  }
  /** The newest revision row of a note and its text, if any. */
  async latestRevision(noteId: string): Promise<{ row: RevisionRow; text: string } | undefined> {
    this.assertUnwritten("revisions");
    const row = await this.ask<IDBCursorWithValue | null>(() =>
      this.tx.objectStore("revisions").openCursor(revisionsOf(noteId), "prev"),
    ).then((cursor) => cursor?.value as RevisionRow | undefined);
    if (!row) return undefined;
    const text = await this.get<RevisionTextRow>("revisionTexts", [noteId, row.seq]);
    if (!text)
      throw new StorageError("unavailable", "A revision text is missing from the database.");
    return { row, text: text.text };
  }

  /** The last ledger row, if any. */
  async lastLedgerRow(): Promise<LedgerRow | undefined> {
    this.assertUnwritten("ledger");
    const cursor = await this.ask<IDBCursorWithValue | null>(() =>
      this.tx.objectStore("ledger").openCursor(null, "prev"),
    );
    return cursor?.value as LedgerRow | undefined;
  }
  /**
   * The content hash of every revision text in `range` (all when absent), keyed `<note id> <seq>`. Read row by row
   * and hashed right away, so the texts are never all held at once.
   */
  revisionHashes(range?: IDBKeyRange): Promise<Map<string, string>> {
    this.assertUnwritten("revisionTexts");
    return this.request<Map<string, string>>(
      () => this.tx.objectStore("revisionTexts").openCursor(range),
      (request, resolve, reject) => {
        const out = new Map<string, string>();
        request.onerror = () =>
          reject(request.error ?? new DOMException("The request failed.", "UnknownError"));
        request.onsuccess = () => {
          const cursor = (request as IDBRequest<IDBCursorWithValue | null>).result;
          if (!cursor) {
            resolve(out);
            return;
          }
          const row = cursor.value as RevisionTextRow;
          out.set(`${row.noteId} ${String(row.seq)}`, contentHash(row.text));
          cursor.continue(); // inside the request's event: the transaction is active
        };
      },
    );
  }

  private bucket(b: string): Promise<BucketRow> {
    let p = this.buckets.get(b);
    if (!p) {
      p = this.get<BucketRow>("summaries", b).then((row) => row ?? { b, notes: {} });
      this.buckets.set(b, p);
    }
    return p;
  }
  /** The summary row of a note, if any (it is in one of its two possible buckets). */
  async note(id: string): Promise<NoteRow | undefined> {
    const suffix = id.slice(-1);
    const [live, trash] = await Promise.all([
      this.bucket(LIVE + suffix),
      this.bucket(TRASH + suffix),
    ]);
    return own(live.notes, id) ?? own(trash.notes, id);
  }
  /** Every summary row outside (`trash` false) or inside the trash, including changes staged by this body. */
  async notesIn(trash: boolean): Promise<NoteRow[]> {
    const prefix = trash ? TRASH : LIVE;
    const rows = await this.all<BucketRow>("summaries", bucketsWith(prefix));
    for (const row of rows)
      if (!this.buckets.has(row.b)) this.buckets.set(row.b, Promise.resolve(row));
    const keys = [...this.buckets.keys()].filter((b) => b.startsWith(prefix)).sort();
    const out: NoteRow[] = [];
    for (const b of keys) {
      const bucket = await this.buckets.get(b)!;
      for (const id in bucket.notes) out.push(bucket.notes[id]!);
    }
    return out;
  }
  /** Stages a summary row in its bucket (and its removal from the other one when the trash state changed). */
  async putNote(row: NoteRow): Promise<void> {
    const target = bucketOf(row);
    const other = (row.trashedAt === null ? TRASH : LIVE) + target.slice(1);
    const [old, bucket] = await Promise.all([this.bucket(other), this.bucket(target)]);
    if (own(old.notes, row.id)) {
      Reflect.deleteProperty(old.notes, row.id);
      this.dirty.set(old.b, old);
    }
    bucket.notes[row.id] = row;
    this.dirty.set(bucket.b, bucket);
  }
  /** Stages the removal of a summary row. */
  async deleteNote(row: NoteRow): Promise<void> {
    const bucket = await this.bucket(bucketOf(row));
    Reflect.deleteProperty(bucket.notes, row.id);
    this.dirty.set(bucket.b, bucket);
  }
  /** `count` consecutive revs; the counter is read once per transaction and written by `finish`. */
  async nextRevs(count: number): Promise<Rev[]> {
    this.revBase ??= this.get<MetaRow>("meta", "rev").then((row) => row?.n ?? 0);
    const base = await this.revBase;
    // Synchronous from here: two calls waiting on the same read never hand out the same rev.
    const first = (this.revTop ?? base) + 1;
    this.revTop = first + count - 1;
    return Array.from({ length: count }, (_, i) => String(first + i));
  }
  async nextRev(): Promise<Rev> {
    return (await this.nextRevs(1))[0]!;
  }

  /**
   * Ends the body: issues every staged write in one synchronous run (see idb-writes.ts), the changed buckets (an
   * emptied bucket row is deleted: never stored empty) and the rev counter after the body's own writes. When the
   * transaction is not active at this moment, they are issued from the next keep-alive event. Resolves once issued.
   */
  finish(): Promise<void> {
    for (const [b, bucket] of this.dirty) {
      if (Object.keys(bucket.notes).length === 0) this.plan.delete("summaries", b);
      else this.plan.put("summaries", bucket);
    }
    if (this.revTop !== undefined)
      this.plan.put("meta", { k: "rev", n: this.revTop } satisfies MetaRow);
    return new Promise<void>((resolve, reject) => {
      const issue = (): void => {
        try {
          this.plan.issue(this.tx);
          resolve();
        } catch (error) {
          reject(asError(error));
        }
      };
      try {
        this.plan.issue(this.tx);
        resolve();
      } catch (error) {
        if (error instanceof InactiveTransaction) this.waiting.push(issue);
        else reject(asError(error));
      } finally {
        // From here a pending keep-alive only issues what waits (the writes, if any), then stops.
        this.bodyDone = true;
      }
    });
  }

  private assertUnwritten(store: StoreName): void {
    if (this.plan.touches(store)) {
      throw new Error(`Read of ${store} after a write to it was staged in the same transaction.`);
    }
  }
}

/** `IdbBackend.destroy` waited for other windows to close the database and gave up waiting (the delete stays queued). */
export class DestroyBlockedError extends StorageError {
  constructor() {
    super("unavailable", "The database is still open in another window.");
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
      revisions: true,
      ledger: true,
    });
    db.onversionchange = () => {
      // Another tab (or a newer app version) wants to upgrade or delete the database:
      // release it right away so that is not blocked, and tell listeners to reload.
      this.shutdown(true);
      options.onVersionChange?.();
    };
    db.onclose = () => this.shutdown(true);
    this.channel =
      typeof BroadcastChannel === "function"
        ? new BroadcastChannel(storageChannelName(name))
        : null;
    if (this.channel) {
      this.channel.onmessage = (e: MessageEvent<Message>) => this.receive(e.data);
    }
  }

  /** Opens (creating when needed) the database. */
  static async open(options: IdbBackendOptions = {}): Promise<IdbBackend> {
    const name = options.name ?? names().db;
    if (!name.startsWith(DB_PREFIX)) {
      throw new StorageError("invalid-input", `Database names start with "${DB_PREFIX}".`);
    }
    if (typeof indexedDB === "undefined") {
      throw new StorageError("unavailable", "IndexedDB is not available.");
    }
    // The OPFS probe runs alongside the database open (it never rejects; `null` = keep bytes in IndexedDB).
    const opfs = options.blobs === "idb" ? Promise.resolve(null) : openOpfsBlobStore(name);
    const db = await new Promise<IDBDatabase>((resolve, reject: (kind: OpenFailure) => void) => {
      const request = indexedDB.open(name, DB_VERSION);
      request.onupgradeneeded = (e) =>
        upgradeSchema(request.result, request.transaction!, e.oldVersion);
      request.onsuccess = () => resolve(request.result);
      // The rejection value is the failure kind (a string), which openIdbBackend turns into an error.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      request.onerror = () => reject(classifyOpenError(request.error, request.transaction?.error));
      // The open continues once the other tab closes its connection; meanwhile tell the user.
      request.onblocked = () => options.onBlocked?.();
    }).catch((error: unknown) => {
      const kind = typeof error === "string" ? error : classifyOpenError(error);
      if (kind === "newer-version") throw new NewerDatabaseError();
      if (kind === "storage-full") throw new StorageFullError();
      // Also another failed upgrade: it was rolled back, the older version is intact.
      throw new StorageError("unavailable", "The database could not be opened.");
    });
    const backend = new IdbBackend(name, db, await opfs, options);
    try {
      await backend.refreshSummaries();
    } catch {
      // Storage full or the like: the notes stay usable with the summaries as stored, and the next open tries again
      // (the version row is written only together with the new summaries).
    }
    return backend;
  }

  /**
   * Derives every summary again from its text when they were derived by another parser version (or the database
   * predates the `parser` row), then records the current version. One transaction: all summaries or none. Texts,
   * revs, times, groups and trash state are not touched, so no event is sent.
   */
  private async refreshSummaries(): Promise<void> {
    const stored = await this.run(["meta"], "readonly", (t) => t.get<MetaRow>("meta", PARSER_KEY));
    if (stored?.n === PARSER_VERSION) return;
    await this.run(["summaries", "texts", "meta"], "readwrite", async (t) => {
      // Another window may have done it in between.
      if ((await t.get<MetaRow>("meta", PARSER_KEY))?.n === PARSER_VERSION) return;
      const texts = new Map((await t.all<TextRow>("texts")).map((r) => [r.id, r.text]));
      for (const row of [...(await t.notesIn(false)), ...(await t.notesIn(true))]) {
        const text = texts.get(row.id);
        if (text === undefined) continue; // never written that way; reading the note reports it
        await t.putNote({ ...row, ...textFacts(text) });
      }
      t.put("meta", { k: PARSER_KEY, n: PARSER_VERSION } satisfies MetaRow);
    });
  }

  /**
   * Deletes a database and its OPFS files. Close every backend on it first. A request that another connection blocks
   * cannot be cancelled: it stays queued and deletes the database as soon as that connection closes. So `blocked`
   * is a wait, not a failure: `onBlocked` is told, and only after `blockedTimeoutMs` (0 = never) does the call
   * reject with `DestroyBlockedError` (the deletion may still complete later).
   */
  static async destroy(
    name: string,
    opts: { onBlocked?: () => void; blockedTimeoutMs?: number } = {},
  ): Promise<void> {
    if (!name.startsWith(DB_PREFIX)) {
      throw new StorageError("invalid-input", `Database names start with "${DB_PREFIX}".`);
    }
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      let timer: ReturnType<typeof setTimeout> | undefined;
      request.onsuccess = () => {
        clearTimeout(timer);
        resolve();
      };
      request.onblocked = () => {
        opts.onBlocked?.();
        const ms = opts.blockedTimeoutMs ?? 0;
        if (ms > 0 && timer === undefined)
          timer = setTimeout(() => reject(new DestroyBlockedError()), ms);
      };
      request.onerror = () => {
        clearTimeout(timer);
        reject(request.error ?? new DOMException("The request failed.", "UnknownError"));
      };
    });
    await deleteOpfsBlobStore(name);
  }

  /** True when attachment bytes go to OPFS (else into IndexedDB rows). */
  get usesOpfs(): boolean {
    return this.files !== null;
  }

  /**
   * Moves OPFS attachment files of an existing note that no `blobs` row (of a note or a trashed note) refers to
   * and that are older than the grace period into the quarantine; deletes quarantined files after a further
   * period (blob-sweep.ts). Does nothing when attachments live in IndexedDB. Call only from the lock-holding tab.
   */
  async sweepOrphanBlobs(options: SweepOptions = {}): Promise<SweepResult> {
    this.assertOpen();
    const files = this.files;
    if (!files) {
      return {
        scanned: 0,
        quarantined: 0,
        quarantinedBytes: 0,
        restored: 0,
        removed: 0,
        removedBytes: 0,
        kept: 0,
      };
    }
    return sweepOrphanFiles({
      files,
      now: this.now(),
      readReferences: () => this.run(["texts", "blobs"], "readonly", (t) => t.sweepReferences()),
      ...options,
    });
  }

  // ---- notes ----

  async list(options: ListOptions = {}): Promise<NoteSummary[]> {
    const inTrash = (options.in ?? "notes") === "trash";
    return this.run(["summaries"], "readonly", async (t) =>
      (await t.notesIn(inTrash)).map(summaryOf),
    );
  }

  async read(id: string): Promise<NoteRecord> {
    const key = normalizeId(id);
    return this.run(["summaries", "texts"], "readonly", async (t) => {
      const row = await this.getNote(t, key);
      return { ...summaryOf(row), text: await this.getText(t, key) };
    });
  }

  async readMany(ids: readonly string[]): Promise<(NoteRecord | null)[]> {
    const keys = ids.map((id) => normalizeId(id));
    if (keys.length === 0) {
      this.assertOpen();
      return [];
    }
    return this.run(["summaries", "texts"], "readonly", async (t) => {
      // Issue every request at once (one transaction, one snapshot), then collect.
      const rows = keys.map((key) => t.note(key));
      const texts = keys.map((key) => t.get<TextRow>("texts", key));
      const out: (NoteRecord | null)[] = [];
      for (let i = 0; i < keys.length; i++) {
        const row = await rows[i]!;
        const text = await texts[i]!;
        if (!row) out.push(null);
        else if (!text) throw missingText();
        else out.push({ ...summaryOf(row), text: text.text });
      }
      return out;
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
    return this.mutate(["summaries", "texts", "groups", "meta"], async (t, events) => {
      if (await t.note(id)) {
        throw new StorageError("already-exists", "A note with this id exists.");
      }
      const groups = await this.loadGroups(t);
      for (const path of this.ensureGroups(t, groups, group)) {
        events.push({ kind: "group", change: "created", path });
      }
      const row: NoteRow = {
        ...facts,
        id,
        group,
        rev: await t.nextRev(),
        modifiedAt: this.now(),
        trashedAt: null,
      };
      await t.putNote(row);
      t.put("texts", { id, text } satisfies TextRow);
      events.push({ kind: "note", change: "created", id: row.id as Ulid, rev: row.rev });
      return summaryOf(row);
    });
  }

  async createMany(
    items: readonly CreateManyItem[],
    options: CreateManyOptions = {},
  ): Promise<CreateManyResult[]> {
    this.assertOpen();
    const chunkSize = Math.min(
      CREATE_MANY_MAX_CHUNK,
      Math.max(1, Math.floor(options.chunkSize ?? 100)),
    );
    const results = new Array<CreateManyResult>(items.length);
    interface Prepared {
      readonly index: number;
      readonly text: string;
      readonly group: GroupPath;
      readonly id: string;
      readonly facts: TextFacts;
    }
    // Checks that need no storage run first, so a bad item never aborts a commit.
    const prepared: Prepared[] = [];
    const seen = new Set<string>();
    let handled = 0;
    items.forEach((item, index) => {
      try {
        checkText(item.text);
        const group = checkGroupPath(item.group ?? "", true);
        const facts = textFacts(item.text);
        if (facts.textId === null) {
          throw new StorageError(
            "invalid-input",
            "A new note needs a valid id in its frontmatter.",
          );
        }
        if (seen.has(facts.textId)) {
          throw new StorageError("already-exists", "A note with this id exists.");
        }
        seen.add(facts.textId);
        prepared.push({ index, text: item.text, group, id: facts.textId, facts });
      } catch (error) {
        results[index] = { ok: false, error: asStorageError(error) };
        handled++;
      }
    });
    let full: StorageError | null = null;
    for (let from = 0; from < prepared.length; from += chunkSize) {
      const chunk = prepared.slice(from, from + chunkSize);
      if (full) {
        for (const p of chunk) results[p.index] = { ok: false, error: full };
      } else {
        try {
          const outcome = await this.commitCreateChunk(chunk);
          chunk.forEach((p, i) => (results[p.index] = outcome[i]!));
        } catch {
          // Nothing of this chunk was stored (one transaction). Retry item by item so one oversized note does
          // not cost its neighbours, and a chunk too big for the space left still stores the notes that fit;
          // once a single note hits the quota, storage is full: stop trying.
          for (const p of chunk) {
            if (full) {
              results[p.index] = { ok: false, error: full };
              continue;
            }
            try {
              const note = await this.create(p.text, { group: p.group });
              results[p.index] = { ok: true, note };
            } catch (error) {
              const err = asStorageError(error);
              if (err.code === "quota-exceeded") full = err;
              results[p.index] = { ok: false, error: err };
            }
          }
        }
      }
      handled += chunk.length;
      options.onChunk?.(handled, items.length);
    }
    if (prepared.length === 0) options.onChunk?.(handled, items.length);
    return results;
  }

  /** One transaction for `chunk`: a note that already exists fails alone, any storage error aborts it all. */
  private commitCreateChunk(
    chunk: readonly {
      readonly text: string;
      readonly group: GroupPath;
      readonly id: string;
      readonly facts: TextFacts;
    }[],
  ): Promise<CreateManyResult[]> {
    return this.mutate(["summaries", "texts", "groups", "meta"], async (t, events) => {
      const groups = await this.loadGroups(t);
      const revs = await t.nextRevs(chunk.length);
      const out: CreateManyResult[] = [];
      const now = this.now();
      for (let i = 0; i < chunk.length; i++) {
        const p = chunk[i]!;
        if (await t.note(p.id)) {
          out.push({
            ok: false,
            error: new StorageError("already-exists", "A note with this id exists."),
          });
          continue;
        }
        let created: GroupPath[];
        try {
          created = this.ensureGroups(t, groups, p.group);
        } catch (error) {
          if (!isStorageError(error)) throw error;
          out.push({ ok: false, error });
          continue;
        }
        for (const path of created) events.push({ kind: "group", change: "created", path });
        const row: NoteRow = {
          ...p.facts,
          id: p.id,
          group: p.group,
          rev: revs[i]!,
          modifiedAt: now,
          trashedAt: null,
        };
        // Staged: each changed bucket is written once for the whole chunk.
        await t.putNote(row);
        t.put("texts", { id: p.id, text: p.text } satisfies TextRow);
        events.push({ kind: "note", change: "created", id: row.id as Ulid, rev: row.rev });
        out.push({ ok: true, note: summaryOf(row) });
      }
      return out;
    });
  }

  async write(id: string, text: string, options: WriteOptions): Promise<NoteSummary> {
    checkText(text);
    if (typeof (options as WriteOptions | undefined)?.expectedRev !== "string") {
      throw new StorageError("invalid-input", "write needs expectedRev.");
    }
    const key = normalizeId(id);
    const facts = textFacts(text);
    return this.mutate(["summaries", "texts", "meta"], async (t, events) => {
      const row = await this.getNote(t, key);
      this.checkRev(row, options.expectedRev);
      this.assertNotTrashed(row);
      if ((await this.getText(t, key)) === text) return summaryOf(row);
      const next: NoteRow = {
        ...facts,
        id: row.id,
        group: row.group,
        rev: await t.nextRev(),
        modifiedAt: this.now(),
        trashedAt: null,
      };
      await t.putNote(next);
      t.put("texts", { id: row.id, text } satisfies TextRow);
      events.push({ kind: "note", change: "updated", id: key, rev: next.rev });
      return summaryOf(next);
    });
  }

  async move(id: string, group: GroupPath, options: MutationOptions = {}): Promise<NoteSummary> {
    checkGroupPath(group, true);
    const key = normalizeId(id);
    return this.mutate(["summaries", "groups", "meta"], async (t, events) => {
      const row = await this.getNote(t, key);
      this.checkRev(row, options.expectedRev);
      this.assertNotTrashed(row);
      if (row.group === group) return summaryOf(row);
      const groups = await this.loadGroups(t);
      const created = this.ensureGroups(t, groups, group);
      const next: NoteRow = { ...row, group, rev: await t.nextRev(), modifiedAt: this.now() };
      await t.putNote(next);
      for (const path of created) events.push({ kind: "group", change: "created", path });
      events.push({ kind: "note", change: "moved", id: key, rev: next.rev });
      return summaryOf(next);
    });
  }

  // ---- trash ----

  async trash(id: string, options: MutationOptions = {}): Promise<NoteSummary> {
    const key = normalizeId(id);
    return this.mutate(["summaries", "meta"], async (t, events) => {
      const row = await this.getNote(t, key);
      this.checkRev(row, options.expectedRev);
      this.assertNotTrashed(row);
      const next: NoteRow = { ...row, trashedAt: this.now(), rev: await t.nextRev() };
      await t.putNote(next);
      events.push({ kind: "note", change: "trashed", id: key, rev: next.rev });
      return summaryOf(next);
    });
  }

  async restore(id: string, options: MutationOptions = {}): Promise<NoteSummary> {
    const key = normalizeId(id);
    return this.mutate(["summaries", "groups", "meta"], async (t, events) => {
      const row = await this.getNote(t, key);
      this.checkRev(row, options.expectedRev);
      if (row.trashedAt === null) {
        throw new StorageError("not-trashed", "The note is not in the trash.");
      }
      // The original group may have been deleted or renamed meanwhile: reuse an existing
      // spelling of each folder, create the rest. Restoring never fails on the group.
      const groups = await this.loadGroups(t);
      const group = this.resolveSpelling(groups, row.group);
      const created = this.ensureGroups(t, groups, group);
      const next: NoteRow = { ...row, group, trashedAt: null, rev: await t.nextRev() };
      await t.putNote(next);
      for (const path of created) events.push({ kind: "group", change: "created", path });
      events.push({ kind: "note", change: "restored", id: key, rev: next.rev });
      return summaryOf(next);
    });
  }

  async purge(id: string, options: MutationOptions = {}): Promise<void> {
    const key = normalizeId(id);
    const stores: StoreName[] = [
      "summaries",
      "texts",
      "blobs",
      "revisions",
      "revisionTexts",
      "meta",
      "ledger",
    ];
    await this.mutate(stores, async (t, events) => {
      const row = await this.getNote(t, key);
      this.checkRev(row, options.expectedRev);
      if (row.trashedAt === null) {
        throw new StorageError(
          "not-trashed",
          "Only a note in the trash can be removed permanently.",
        );
      }
      const ledger = await this.ledgerTail(t);
      this.stageLedger(t, ledger, [{ kind: "purge", noteId: key }]);
      for (const blob of await t.blobsOf(key)) t.delete("blobs", [key, blob.key]);
      // Its history goes with it (purge is the explicit, permanent removal of the note).
      t.delete("revisions", revisionsOf(key));
      t.delete("revisionTexts", revisionsOf(key));
      t.delete("meta", pruneLogKey(key));
      t.delete("texts", key);
      await t.deleteNote(row);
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
      for (const p of this.ensureGroups(t, groups, path)) {
        events.push({ kind: "group", change: "created", path: p });
      }
    });
  }

  async renameGroup(from: GroupPath, to: GroupPath): Promise<void> {
    checkGroupPath(from, false);
    checkGroupPath(to, false);
    const fromKey = groupKey(from);
    const toKey = groupKey(to);
    await this.mutate(["summaries", "groups", "meta"], async (t, events) => {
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

      const moved: [string, GroupPath][] = [];
      for (const [key, path] of groups) {
        if (key === fromKey || key.startsWith(fromKey + "/")) moved.push([key, path]);
      }
      const mapPath = (path: GroupPath): GroupPath => to + path.slice(from.length);
      const created = parent !== "" ? this.ensureGroups(t, groups, parent) : [];
      for (const [key] of moved) {
        groups.delete(key);
        t.delete("groups", key);
      }
      for (const [, path] of moved) {
        const next = mapPath(path);
        groups.set(groupKey(next), next);
        t.put("groups", { key: groupKey(next), path: next } satisfies GroupRow);
      }
      const movedNotes: NoteRow[] = [];
      for (const row of await t.notesIn(false)) {
        // Trashed notes keep their original group.
        const k = groupKey(row.group);
        if (k === fromKey || k.startsWith(fromKey + "/")) {
          const next: NoteRow = {
            ...row,
            group: mapPath(row.group),
            rev: await t.nextRev(),
            modifiedAt: this.now(),
          };
          await t.putNote(next);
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
    await this.mutate(["summaries", "groups"], async (t, events) => {
      const groups = await this.loadGroups(t);
      if (groups.get(key) !== path) throw new StorageError("not-found", "No such group.");
      for (const k of groups.keys()) {
        if (k.startsWith(key + "/"))
          throw new StorageError("not-empty", "The group has subgroups.");
      }
      for (const row of await t.notesIn(false)) {
        if (groupKey(row.group) === key) {
          throw new StorageError("not-empty", "The group has notes.");
        }
      }
      t.delete("groups", key);
      events.push({ kind: "group", change: "deleted", path });
    });
  }

  async trashGroup(path: GroupPath): Promise<GroupTrashResult> {
    checkGroupPath(path, false);
    const key = groupKey(path);
    return this.mutate(["summaries", "groups", "meta"], async (t, events) => {
      const groups = await this.loadGroups(t);
      if (groups.get(key) !== path) throw new StorageError("not-found", "No such group.");
      const removed = [...groups.values()]
        .filter((g) => isInGroup(g, path))
        .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
      const hit = (await t.notesIn(false)).filter((row) => isInGroup(row.group, path));
      const trashedAt = hit.length > 0 ? this.now() : null;
      const trashed: NoteRow[] = [];
      for (const row of hit) {
        const next: NoteRow = { ...row, trashedAt, rev: await t.nextRev() };
        await t.putNote(next);
        trashed.push(next);
      }
      for (const g of removed) t.delete("groups", groupKey(g));
      for (const row of trashed) {
        events.push({ kind: "note", change: "trashed", id: row.id as Ulid, rev: row.rev });
      }
      for (const g of removed) events.push({ kind: "group", change: "deleted", path: g });
      return { trashedAt, notes: trashed.map(summaryOf), groups: removed };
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
      const info = await this.mutate(["summaries", "blobs"], async (t, events) => {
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
          trashedAt: null,
        };
        t.put("blobs", next);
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
    const row = await this.run(["summaries", "blobs"], "readonly", async (t) => {
      await this.getNote(t, id);
      const blob = await t.get<BlobRow>("blobs", [id, key]);
      if (blob?.name !== name) throw new StorageError("not-found", "No such attachment.");
      return blob;
    });
    if (row.file !== null) {
      let bytes = await this.files?.read(id, row.file);
      // Swept into the quarantine while its row was not yet committed (blob-sweep.ts): put it back.
      if (
        bytes === null &&
        (await this.files?.restoreQuarantined(id, row.file).catch(() => false))
      ) {
        bytes = await this.files?.read(id, row.file);
      }
      if (!bytes) throw new StorageError("not-found", "The attachment data is missing.");
      return bytes;
    }
    return new Uint8Array(row.data!.slice(0));
  }

  async listBlobs(noteId: string, options: ListBlobsOptions = {}): Promise<BlobInfo[]> {
    const id = normalizeId(noteId);
    return this.run(["summaries", "blobs"], "readonly", async (t) => {
      await this.getNote(t, id);
      return (await t.blobsOf(id))
        .filter((b) => (b.trashedAt ?? null) === null || options.includeTrashed === true)
        .map(blobInfo)
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    });
  }

  async listAllBlobs(options: ListBlobsOptions = {}): Promise<NoteBlobInfo[]> {
    return this.run(["blobs"], "readonly", async (t) => {
      return (await t.blobInfos())
        .filter((b) => b.trashedAt === null || options.includeTrashed === true)
        .sort(
          (a, b) =>
            (a.noteId < b.noteId ? -1 : a.noteId > b.noteId ? 1 : 0) ||
            (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
        );
    });
  }

  async trashBlob(noteId: string, name: string): Promise<BlobInfo> {
    return this.setBlobTrashed(noteId, name, true);
  }

  async restoreBlob(noteId: string, name: string): Promise<BlobInfo> {
    return this.setBlobTrashed(noteId, name, false);
  }

  /** Marks or unmarks one attachment row; the bytes (file or row data) are never touched. */
  private async setBlobTrashed(noteId: string, name: string, trash: boolean): Promise<BlobInfo> {
    checkBlobName(name);
    const id = normalizeId(noteId);
    const key = nameKey(name);
    this.assertOpen();
    return this.mutate(["summaries", "blobs"], async (t, events) => {
      await this.getNote(t, id);
      const row = await t.get<BlobRow>("blobs", [id, key]);
      if (row?.name !== name) throw new StorageError("not-found", "No such attachment.");
      if (((row.trashedAt ?? null) !== null) === trash) return blobInfo(row);
      const next: BlobRow = { ...row, trashedAt: trash ? this.now() : null };
      t.put("blobs", next);
      events.push({ kind: "blob", change: trash ? "trashed" : "restored", noteId: id, name });
      return blobInfo(next);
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
    const expected = (options as { expectedRev?: string | null } | undefined)?.expectedRev;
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
      if (old?.text === text) return vaultRecord(key, old);
      const row: VaultFileRow = {
        k: vaultKey(key),
        text,
        rev: await t.nextRev(),
        modifiedAt: this.now(),
      };
      t.put("meta", row);
      events.push({ kind: "vault-file", change: "written", name: key, rev: row.rev });
      return vaultRecord(key, row);
    });
  }

  async listVaultFiles(dir: VaultFileDir): Promise<VaultFileRecord[]> {
    const d = checkVaultFileDir(dir);
    if (d === "skills-removed") {
      return this.run(["meta"], "readonly", async (t) => {
        const prefix = "vault-trash:";
        const rows = await t.all<VaultFileRow>("meta", IDBKeyRange.bound(prefix, `${prefix}￿`));
        const out: VaultFileRecord[] = [];
        for (const r of rows) {
          // vault-trash:<time>:<rev>:<name>; a name has no colon.
          const m = /^vault-trash:(\d+):[^:]*:(skills\/.+)$/.exec(r.k);
          if (m) out.push({ ...vaultRecord(m[2] as VaultFileName, r), modifiedAt: Number(m[1]) });
        }
        return out.sort((a, b) => b.modifiedAt - a.modifiedAt || (a.name < b.name ? -1 : 1));
      });
    }
    return this.run(["meta"], "readonly", async (t) => {
      const prefix = vaultKey(`${d}/` as VaultFileName);
      const rows = await t.all<VaultFileRow>("meta", IDBKeyRange.bound(prefix, `${prefix}￿`));
      return rows
        .map((r) => vaultRecord(r.k.slice("vault:".length) as VaultFileName, r))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    });
  }

  async trashVaultFile(
    name: VaultFileName,
    options: { readonly expectedRev: Rev },
  ): Promise<VaultFileRecord> {
    const key = checkFolderVaultFileName(name);
    const expected = (options as { expectedRev?: unknown } | undefined)?.expectedRev;
    if (typeof expected !== "string") {
      throw new StorageError("invalid-input", "trashVaultFile needs expectedRev (a rev).");
    }
    return this.mutate(["meta"], async (t, events) => {
      const old = await t.get<VaultFileRow>("meta", vaultKey(key));
      if (!old) throw new StorageError("not-found", "No such vault file.");
      if (old.rev !== expected) {
        throw new StorageError("conflict", "The vault file changed since it was read.", old.rev);
      }
      // The bytes stay in the store under a trash key; nothing lists it.
      t.put("meta", { ...old, k: `vault-trash:${String(this.now())}:${old.rev}:${key}` });
      t.delete("meta", vaultKey(key));
      events.push({ kind: "vault-file", change: "written", name: key, rev: old.rev });
      return vaultRecord(key, old);
    });
  }

  // ---- revisions ----

  async listRevisions(noteId: string): Promise<RevisionHistory> {
    const key = normalizeId(noteId);
    return this.run(["summaries", "revisions", "meta"], "readonly", async (t) => {
      await this.getNote(t, key);
      const rows = await t.all<RevisionRow>("revisions", revisionsOf(key));
      const log = await t.get<PruneLogRow>("meta", pruneLogKey(key));
      return { revisions: rows.map(revisionInfo).reverse(), pruned: [...(log?.log ?? [])] };
    });
  }

  async readRevision(noteId: string, revisionId: string): Promise<RevisionRecord> {
    const key = normalizeId(noteId);
    const seq = revisionSeq(checkRevisionId(revisionId));
    return this.run(["summaries", "revisions", "revisionTexts"], "readonly", async (t) => {
      await this.getNote(t, key);
      const row = seq === null ? undefined : await t.get<RevisionRow>("revisions", [key, seq]);
      const text = row && (await t.get<RevisionTextRow>("revisionTexts", [key, row.seq]));
      if (!row || !text) throw new StorageError("not-found", "No such revision.");
      return { ...revisionInfo(row), text: text.text };
    });
  }

  async saveRevision(
    noteId: string,
    options: SaveRevisionOptions = {},
  ): Promise<SaveRevisionResult> {
    const key = normalizeId(noteId);
    checkRetention(options.retention);
    const authors = checkRevisionAuthors(options.authors);
    const reason: string = options.reason ?? "auto";
    if (reason !== "auto" && reason !== "manual" && reason !== "before-ai") {
      throw new StorageError("invalid-input", "A revision is saved as auto, manual or before-ai.");
    }
    return this.mutate(REVISION_STORES, async (t, events) => {
      const row = await this.getNote(t, key);
      this.assertNotTrashed(row);
      const text = await this.getText(t, key);
      const latest = await t.latestRevision(key);
      if (latest?.text === text) {
        return { revision: revisionInfo(latest.row), created: false, pruned: [] };
      }
      const ledger = await this.ledgerTail(t);
      const history = await this.readHistory(t, key, options.retention, ledger !== null);
      const info = await this.addRevision(t, row, text, reason, null, authors);
      const pruned = this.prune(t, key, history, [info], new Set([info.id]));
      this.stageLedger(t, ledger, [
        { kind: "save", noteId: key, revId: info.id, contentSha256: contentHash(text) },
        ...pruneEvents(key, history, pruned),
      ]);
      events.push({ kind: "revision", change: "saved", noteId: key, revisionIds: [info.id] });
      if (pruned.length > 0) {
        events.push({
          kind: "revision",
          change: "pruned",
          noteId: key,
          revisionIds: pruned.map((r) => r.id),
        });
      }
      return { revision: info, created: true, pruned };
    });
  }

  async restoreRevision(
    noteId: string,
    revisionId: string,
    options: RestoreRevisionOptions,
  ): Promise<RestoreRevisionResult> {
    const key = normalizeId(noteId);
    const rid = checkRevisionId(revisionId);
    checkRetention(options.retention);
    if (typeof (options as { expectedRev?: string } | undefined)?.expectedRev !== "string") {
      throw new StorageError("invalid-input", "restoreRevision needs expectedRev.");
    }
    const authors = checkRevisionAuthors(options.authors);
    const seq = revisionSeq(rid);
    return this.mutate(REVISION_STORES, async (t, events) => {
      const row = await this.getNote(t, key);
      this.checkRev(row, options.expectedRev);
      this.assertNotTrashed(row);
      const source =
        seq === null ? undefined : await t.get<RevisionTextRow>("revisionTexts", [key, seq]);
      if (!source) throw new StorageError("not-found", "No such revision.");
      const current = await this.getText(t, key);
      if (source.text === current) {
        return {
          summary: summaryOf(row),
          changed: false,
          before: null,
          restored: null,
          pruned: [],
        };
      }
      const latest = await t.latestRevision(key);
      const keptBefore = latest?.text === current ? revisionInfo(latest.row) : null;
      const ledger = await this.ledgerTail(t);
      const history = await this.readHistory(t, key, options.retention, ledger !== null);
      const before =
        keptBefore ?? (await this.addRevision(t, row, current, "before-restore", null, authors));
      const next: NoteRow = {
        ...textFacts(source.text),
        id: row.id,
        group: row.group,
        rev: await t.nextRev(),
        modifiedAt: this.now(),
        trashedAt: null,
      };
      await t.putNote(next);
      t.put("texts", { id: row.id, text: source.text } satisfies TextRow);
      const restored = await this.addRevision(t, next, source.text, "restore", rid, authors);
      const added = keptBefore ? [restored] : [before, restored];
      const pruned = this.prune(t, key, history, added, new Set([before.id, restored.id]));
      this.stageLedger(t, ledger, [
        ...(keptBefore
          ? []
          : [
              {
                kind: "before-restore",
                noteId: key,
                revId: before.id,
                contentSha256: contentHash(current),
              } as const,
            ]),
        {
          kind: "restore",
          noteId: key,
          revId: restored.id,
          contentSha256: contentHash(source.text),
        },
        ...pruneEvents(key, history, pruned),
      ]);
      if (!keptBefore) {
        events.push({ kind: "revision", change: "saved", noteId: key, revisionIds: [before.id] });
      }
      events.push({ kind: "note", change: "updated", id: key, rev: next.rev });
      events.push({ kind: "revision", change: "saved", noteId: key, revisionIds: [restored.id] });
      if (pruned.length > 0) {
        events.push({
          kind: "revision",
          change: "pruned",
          noteId: key,
          revisionIds: pruned.map((r) => r.id),
        });
      }
      return { summary: summaryOf(next), changed: true, before, restored, pruned };
    });
  }

  // ---- history ledger ----

  async ledgerStatus(): Promise<LedgerStatus> {
    return this.run(["meta", "ledger"], "readonly", (t) => this.readLedgerStatus(t));
  }

  async setLedgerEnabled(enabled: boolean): Promise<LedgerStatus> {
    if (typeof enabled !== "boolean") {
      throw new StorageError("invalid-input", "setLedgerEnabled takes true or false.");
    }
    if (!enabled) {
      return this.mutate(["meta", "ledger"], async (t) => {
        const status = await this.readLedgerStatus(t);
        if (status.ledgerId === null || !status.enabled) return status;
        t.put("meta", {
          k: LEDGER_CONFIG_KEY,
          ledgerId: status.ledgerId,
          enabled: false,
        } satisfies LedgerConfigRow);
        return { ...status, enabled: false };
      });
    }
    // One transaction over every store the catch-up reads: no revision change can interleave (docs/LEDGER.md 4.5).
    return this.mutate(["revisions", "revisionTexts", "meta", "ledger"], async (t) => {
      const config = await t.get<LedgerConfigRow>("meta", LEDGER_CONFIG_KEY);
      if (config?.enabled) return this.readLedgerStatus(t);
      const rows = config ? await t.all<LedgerRow>("ledger") : [];
      const revisionRows = await t.all<RevisionRow>("revisions");
      const hashes = await t.revisionHashes();
      const revisions = revisionRows.map((r) => {
        const sha = hashes.get(`${r.noteId} ${String(r.seq)}`);
        if (sha === undefined)
          throw new StorageError("unavailable", "A revision text is missing from the database.");
        return { noteId: r.noteId, revId: String(r.seq), at: r.at, contentSha256: sha };
      });
      const now = this.now();
      const ledgerId = config?.ledgerId ?? ulid(now);
      const last = rows.at(-1);
      let lines = rows.map((r) => r.line);
      let head: LedgerHead;
      if (last) head = { seq: last.seq, entryHash: entryHash(last.line) };
      else {
        const genesis = genesisLine(ledgerId, now);
        t.put("ledger", { seq: 0, line: genesis } satisfies LedgerRow);
        lines = [genesis];
        head = { seq: 0, entryHash: entryHash(genesis) };
      }
      const tail: LedgerTail = { ledgerId, head };
      const events = planLedgerCatchUp(lines, revisions);
      this.stageLedger(t, tail, events, now);
      t.put("meta", { k: LEDGER_CONFIG_KEY, ledgerId, enabled: true } satisfies LedgerConfigRow);
      const headAt = events.length > 0 || !last ? now : headAtOf(last);
      return { enabled: true, ledgerId, head: tail.head, headAt };
    });
  }

  async readLedger(): Promise<LedgerContents> {
    return this.run(["meta", "ledger"], "readonly", async (t) => {
      const config = await t.get<LedgerConfigRow>("meta", LEDGER_CONFIG_KEY);
      if (!config) throw new StorageError("not-found", "No history ledger yet.");
      const rows = await t.all<LedgerRow>("ledger");
      return { ledgerId: config.ledgerId, text: rows.map((r) => `${r.line}\n`).join("") };
    });
  }

  private async readLedgerStatus(t: Tx): Promise<LedgerStatus> {
    const config = await t.get<LedgerConfigRow>("meta", LEDGER_CONFIG_KEY);
    if (!config) return { enabled: false, ledgerId: null, head: null, headAt: null };
    const last = await t.lastLedgerRow();
    return {
      enabled: config.enabled,
      ledgerId: config.ledgerId,
      head: last ? { seq: last.seq, entryHash: entryHash(last.line) } : null,
      headAt: last ? headAtOf(last) : null,
    };
  }

  // ---- events, lifecycle ----

  watch(listener: StorageListener): Unsubscribe {
    this.assertOpen();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- the interface is Promise-based; this closes synchronously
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

  /**
   * Runs `body` in one transaction; any throw aborts it and rejects with the mapped error. In a read-write
   * transaction the body only stages its writes; they are issued together after it returned (`Tx.finish`), so the
   * transaction commits all of them or none.
   *
   * WebKit delivers a request's event and the awaiting code's continuation separately while a window is being
   * opened (`window.open`); `Tx` keeps the transaction alive across that gap, so a body never finds it finished.
   * Should one still find it finished before anything was written (a browser that ends transactions some other
   * way), the body runs again, once, in a fresh transaction: safe, since nothing of it was written.
   */
  private async run<T>(
    stores: StoreName[],
    mode: IDBTransactionMode,
    body: (t: Tx) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.runOnce(stores, mode, body, true);
    } catch (error) {
      if (!(error instanceof FinishedTransaction)) throw error;
    }
    try {
      return await this.runOnce(stores, mode, body, false);
    } catch (error) {
      throw mapError(error);
    }
  }

  private async runOnce<T>(
    stores: StoreName[],
    mode: IDBTransactionMode,
    body: (t: Tx) => Promise<T>,
    reportFinished: boolean,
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
    const t = new Tx(tx);
    let result: T;
    try {
      result = await body(t);
      await t.finish(); // a read-only body has nothing staged: this only ends the keep-alive
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // Already finished or aborted.
      }
      const finished =
        error instanceof FinishedTransaction || (!t.writesStarted && isFinishedTransaction(error));
      if (reportFinished && finished) throw new FinishedTransaction();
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
    let events: EventBody[] = [];
    const result = await this.run(stores, "readwrite", (t) => {
      // A body that runs again starts with no events of the attempt that wrote nothing.
      events = [];
      return body(t, events);
    });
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

  private receive(message: Message | null): void {
    if (this.closed || message?.db !== this.name || message.from === this.instanceId) {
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
    const row = await t.note(id);
    if (!row) throw new StorageError("not-found", "No such note.");
    return row;
  }

  /** The exact text of a note whose summary row exists. */
  private async getText(t: Tx, id: string): Promise<string> {
    const row = await t.get<TextRow>("texts", id);
    if (!row) throw missingText();
    return row.text;
  }

  private checkRev(row: NoteRow, expectedRev: Rev | undefined): void {
    if (expectedRev !== undefined && expectedRev !== row.rev) {
      throw new StorageError("conflict", "The note changed since it was read.", row.rev);
    }
  }

  private assertNotTrashed(row: NoteRow): void {
    if (row.trashedAt !== null) throw new StorageError("trashed", "The note is in the trash.");
  }

  /** Stages a snapshot of `text` as the newest revision of note `row` (its row and its text, together). */
  private async addRevision(
    t: Tx,
    row: NoteRow,
    text: string,
    reason: RevisionReason,
    restoredFrom: string | null,
    authors: readonly RevisionAuthor[] | undefined,
  ): Promise<RevisionInfo> {
    const seq = Number(await t.nextRev());
    const info: RevisionRow = {
      noteId: row.id,
      seq,
      at: this.now(),
      noteRev: row.rev,
      size: row.size,
      reason,
      restoredFrom,
      ...(authors ? { authors } : {}),
    };
    t.put("revisions", info);
    t.put("revisionTexts", { noteId: row.id, seq, text } satisfies RevisionTextRow);
    return revisionInfo(info);
  }

  /**
   * What pruning needs, read before the body stages any revision (a body never reads what it wrote): the note's
   * revision rows (oldest first) and its pruning records. `null` when no retention is given (nothing is pruned).
   */
  private async readHistory(
    t: Tx,
    noteId: string,
    retention: RetentionPolicy | undefined,
    withHashes: boolean,
  ): Promise<PruneInput | null> {
    if (!retention) return null;
    const rows = await t.all<RevisionRow>("revisions", revisionsOf(noteId));
    const log = await t.get<PruneLogRow>("meta", pruneLogKey(noteId));
    const hashes = withHashes ? await t.revisionHashes(revisionsOf(noteId)) : null;
    return { retention, revisions: rows.map(revisionInfo), log: log?.log ?? [], hashes };
  }

  /**
   * The enabled ledger's id and head, read before the body stages anything (it writes `meta` and `ledger`); `null`
   * while the ledger is off or was never turned on.
   */
  private async ledgerTail(t: Tx): Promise<LedgerTail | null> {
    const config = await t.get<LedgerConfigRow>("meta", LEDGER_CONFIG_KEY);
    if (!config?.enabled) return null;
    const last = await t.lastLedgerRow();
    if (!last) throw new StorageError("unavailable", "The history ledger is missing its lines.");
    return { ledgerId: config.ledgerId, head: { seq: last.seq, entryHash: entryHash(last.line) } };
  }

  /**
   * Stages the lines of `events` after `tail` in the body's transaction, so they commit together with the change
   * they record or not at all (docs/LEDGER.md 4.2). Nothing while the ledger is off.
   */
  private stageLedger(
    t: Tx,
    tail: LedgerTail | null,
    events: readonly LedgerEvent[],
    at: EpochMs = this.now(),
  ): void {
    if (!tail || events.length === 0) return;
    const first = tail.head.seq + 1;
    const next = appendLedgerLines(tail.head, events, at);
    next.lines.forEach((line, i) => {
      t.put("ledger", { seq: first + i, line } satisfies LedgerRow);
    });
    tail.head = next.head;
  }

  /**
   * Stages the removal of what the retention policy drops from the note's revisions (those read by `readHistory`
   * plus `added`, the ones this body staged, newest last) and the record of it.
   */
  private prune(
    t: Tx,
    noteId: string,
    history: PruneInput | null,
    added: readonly RevisionInfo[],
    protect: ReadonlySet<string>,
  ): RevisionInfo[] {
    if (!history) return [];
    const all = [...history.revisions, ...added];
    const plan = new Set(
      planRetention(all, this.now(), history.retention, protect).map((r) => r.id),
    );
    if (plan.size === 0) return [];
    const pruned = all.filter((r) => plan.has(r.id));
    for (const r of pruned) {
      t.delete("revisions", [noteId, Number(r.id)]);
      t.delete("revisionTexts", [noteId, Number(r.id)]);
    }
    const record: PruneRecord = {
      at: this.now(),
      count: pruned.length,
      size: pruned.reduce((n, r) => n + r.size, 0),
    };
    t.put("meta", {
      k: pruneLogKey(noteId),
      log: [record, ...history.log].slice(0, PRUNE_LOG_LIMIT),
    } satisfies PruneLogRow);
    return pruned;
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

  /** Stages the groups of `planGroups` (and adds them to `groups`, the body's view of the store). */
  private ensureGroups(t: Tx, groups: Map<string, GroupPath>, group: GroupPath): GroupPath[] {
    const missing = this.planGroups(groups, group);
    for (const path of missing) {
      groups.set(groupKey(path), path);
      t.put("groups", { key: groupKey(path), path } satisfies GroupRow);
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

/** `atMs` of a stored ledger line (`null` when the line cannot be read). */
function headAtOf(row: LedgerRow): EpochMs | null {
  const e = parseLedgerLine(row.line);
  return typeof e === "string" ? null : e.atMs;
}

/** The `prune` lines of revisions a retention rule removed (their hashes were read by `readHistory`). */
function pruneEvents(
  noteId: Ulid,
  history: PruneInput | null,
  pruned: readonly RevisionInfo[],
): LedgerEvent[] {
  const hashes = history?.hashes;
  if (!hashes) return [];
  return pruned.map((r) => {
    const sha = hashes.get(`${noteId} ${r.id}`);
    if (sha === undefined)
      throw new StorageError("unavailable", "A revision text is missing from the database.");
    return { kind: "prune", noteId, revId: r.id, contentSha256: sha };
  });
}
