// Storage contract shared by every note backend (docs/STORAGE.md).
// Types only. Pure TypeScript: no DOM, Node or Electron APIs.
//
// The unit of storage is the exact note text. A backend stores and returns it
// unchanged: it never parses-and-reserializes, normalizes line endings or Unicode,
// adds or removes a BOM, or touches frontmatter. Parsing happens only to build
// read-only summaries.

import type { StorageError } from "./errors";
import type { LedgerHead } from "../ledger/format";
import type {
  FrontmatterState,
  GroupPath,
  KnownMetadata,
  ReadOnlyReason,
  Ulid,
  VaultPath,
} from "../format/types";

/**
 * Opaque revision token of a note (an ETag). Changes on every mutation of the note
 * (text, group, trash state). Compare by equality only; never parse or order it.
 */
export type Rev = string;

/** Milliseconds since the Unix epoch. */
export type EpochMs = number;

/**
 * What a backend can do. The UI hides features whose flag is false. Flags may be
 * added later; a missing flag means "not supported".
 */
export interface StorageCapabilities {
  /** Short backend kind, e.g. `memory`, `idb`, `electron-folder`. Not shown to users. */
  readonly kind: string;
  /** Data survives a reload / restart of the app. */
  readonly persistent: boolean;
  /** Groups are real folders on a file system the user can see. */
  readonly folders: boolean;
  /** Notes have real file names; `NoteSummary.path` is set. */
  readonly fileNames: boolean;
  /** Attachments (`putBlob`/`getBlob`/`listBlobs`) are supported. */
  readonly blobs: boolean;
  /** Changes made outside this instance (other tab, other app, sync) are reported as events. */
  readonly externalChanges: boolean;
  /** Vault files in `.postapad/` (`readVaultFile`/`writeVaultFile`) are supported. */
  readonly vaultFiles: boolean;
  /** Local revision history (`listRevisions`/`readRevision`/`saveRevision`/`restoreRevision`) is supported. */
  readonly revisions: boolean;
  /**
   * Tamper-evident history ledger (`ledgerStatus`/`setLedgerEnabled`/`readLedger`, docs/LEDGER.md). Needs
   * `revisions`. Optional: absent means not supported.
   */
  readonly ledger?: boolean;
}

/** Read-only view of a stored note, without its text. */
export interface NoteSummary {
  /** Storage key, upper-case ULID. Fixed when the note is created; never changes. */
  readonly id: Ulid;
  readonly rev: Rev;
  /** Folder path of the note; `""` = vault root (no group). */
  readonly group: GroupPath;
  /** Vault-relative file path when `capabilities.fileNames`; otherwise absent. */
  readonly path?: VaultPath;
  /** Size of the text in UTF-8 bytes (own-size accounting). */
  readonly size: number;
  /** Time of the last stored change of text or group (backend clock). */
  readonly modifiedAt: EpochMs;
  /** Set while the note is in the trash. */
  readonly trashedAt: EpochMs | null;
  /** Frontmatter state of the stored text. */
  readonly frontmatter: FrontmatterState;
  /** Valid known metadata of the stored text (FORMAT.md §3.3). */
  readonly metadata: KnownMetadata;
  /**
   * The `id` written in the stored text, or `null`. Differs from `id` only when the
   * text was edited so that its id is missing, invalid or changed; the app should warn.
   */
  readonly textId: Ulid | null;
  /** Set when the stored text must be opened read-only (FORMAT.md §2.1, §7). */
  readonly readOnly: ReadOnlyReason | null;
  /**
   * Display title of the stored text: the frontmatter `title` when not blank, else the title derived from
   * the body (FORMAT.md §3.5). `null` when neither gives one (the app shows its own placeholder). Lets a
   * note list show titles without reading every text.
   */
  readonly title: string | null;
}

/** A stored note with its exact text. */
export interface NoteRecord extends NoteSummary {
  readonly text: string;
}

export interface ListOptions {
  /** `notes` (default): notes not in the trash. `trash`: notes in the trash. */
  readonly in?: "notes" | "trash";
}

export interface CreateOptions {
  /** Target group; `""` (default) = vault root. Missing folders are created. */
  readonly group?: GroupPath;
}

/** One note for `createMany`. */
export interface CreateManyItem {
  readonly text: string;
  /** Target group; `""` (default) = vault root. */
  readonly group?: GroupPath;
}

export interface CreateManyOptions {
  /** Notes per commit (default and upper bound are backend-specific; at least 1). */
  readonly chunkSize?: number;
  /** Called after each chunk was committed (or failed) with the number of items handled so far and the total. */
  readonly onChunk?: (handled: number, total: number) => void;
}

/** The outcome of one item of `createMany`: the stored note, or why it was not stored. */
export type CreateManyResult =
  | { readonly ok: true; readonly note: NoteSummary }
  | { readonly ok: false; readonly error: StorageError };

export interface WriteOptions {
  /** Required: the rev the caller last read. A different stored rev rejects with `conflict`. */
  readonly expectedRev: Rev;
}

export interface MutationOptions {
  /** When given, a different stored rev rejects with `conflict`. */
  readonly expectedRev?: Rev;
}

/** Result of `trashGroup`. */
export interface GroupTrashResult {
  /** The `trashedAt` every trashed note got; `null` when no note was trashed. */
  readonly trashedAt: EpochMs | null;
  /** Summaries of the notes this call trashed (notes already in the trash are not included). */
  readonly notes: readonly NoteSummary[];
  /** The removed groups (the group and every subgroup) in descending UTF-16 code unit order, so each subgroup comes before its parent. */
  readonly groups: readonly GroupPath[];
}

export interface BlobInfo {
  /** File name of the attachment, unique per note (compared after NFC + case folding). */
  readonly name: string;
  readonly size: number;
  /** Media type given on `putBlob`, else `""`. */
  readonly type: string;
  readonly modifiedAt: EpochMs;
  /** When the attachment was moved to the trash (`trashBlob`); `null` for an attachment in use. */
  readonly trashedAt: EpochMs | null;
}

/** An attachment together with the note it belongs to (the rows of `listAllBlobs`). */
export interface NoteBlobInfo extends BlobInfo {
  readonly noteId: string;
}

export interface ListBlobsOptions {
  /** Also list attachments in the trash (each has `trashedAt`). Default: only those in use. */
  readonly includeTrashed?: boolean;
}

export interface PutBlobOptions {
  readonly type?: string;
}

/**
 * Files in the vault's `.postapad/` folder that storage carries (an allowlist; names are
 * relative to `.postapad/`). They are not notes: never listed, trashed or exported as notes.
 */
export type VaultFileName = "labels.json" | SkillVaultFileName;

/** `skills/<id>.md`: one edited AI skill file (docs/FORMAT.md §5.5); `<id>` is `[a-z0-9][a-z0-9-]{0,39}`. */
export type SkillVaultFileName = `skills/${string}.md`;

/**
 * Folders of vault files that can be listed (`listVaultFiles`). `skills-removed` lists the skill files that were moved
 * to the vault's trash (newest first); `modifiedAt` is then when the file was moved there. They are read-only records:
 * to restore one, write its text as a new skill file.
 */
export type VaultFileDir = "skills" | "skills-removed";

/** A vault file with its exact text. */
export interface VaultFileRecord {
  readonly name: VaultFileName;
  readonly text: string;
  /** Opaque, like a note's rev. Changes on every change of the text. */
  readonly rev: Rev;
  /** Size of the text in UTF-8 bytes. */
  readonly size: number;
  readonly modifiedAt: EpochMs;
  /** `invalid-utf8`: the stored bytes are not UTF-8 (`text` is a lossy decoding); writes fail. */
  readonly readOnly: "invalid-utf8" | null;
}

export interface VaultFileWriteOptions {
  /**
   * Required: the rev the caller last read, or `null` for "the file must not exist yet".
   * Anything else rejects with `conflict` (`currentRev` = stored rev, `null` when missing).
   */
  readonly expectedRev: Rev | null;
}

// ---- revisions (capability `revisions`) ----

/**
 * Why a revision was taken. `auto`: the app's idle snapshot. `manual`: the user asked for one. `before-restore`: the
 * text a restore replaced. `before-ai`: the text just before an AI result was accepted into the note. `restore`: the text a restore wrote (a copy of an older revision).
 */
export type RevisionReason = "auto" | "manual" | "before-ai" | "before-restore" | "restore";

/**
 * Who a revision's changes came from. `device`: a Postapad device (this one or a session peer). `external`: an edit
 * made outside Postapad (a file change merged in, a rebase). `server`: a Postapad server acting on its own.
 */
export type RevisionAuthorKind = "device" | "external" | "server";

/**
 * One author of a revision (docs/STORAGE.md §3 Revisions). Stored with the revision only, never in the note file.
 * `name` is the display name at save time (a snapshot, never updated); it may be empty.
 */
export interface RevisionAuthor {
  readonly kind: RevisionAuthorKind;
  /** The device's identity, or `null` when there is none (`external`, or a device without an identity yet). */
  readonly deviceId: string | null;
  readonly name: string;
}

/** A stored snapshot of a note's exact text, without the text. */
export interface RevisionInfo {
  /** Opaque, unique within the note. Compare by equality only. */
  readonly id: string;
  readonly noteId: Ulid;
  /** When the snapshot was taken (backend clock). */
  readonly at: EpochMs;
  /** The note rev whose text was copied. */
  readonly noteRev: Rev;
  /** Size of the text in UTF-8 bytes. */
  readonly size: number;
  readonly reason: RevisionReason;
  /** For `restore`: the revision whose text was restored; else `null`. */
  readonly restoredFrom: string | null;
  /**
   * Who the text's changes since the previous revision came from, as the writer of the revision gave them (in that
   * order). Absent: unknown (no authors were given, or the revision is older than this field).
   */
  readonly authors?: readonly RevisionAuthor[];
}

/** A revision with its exact text. */
export interface RevisionRecord extends RevisionInfo {
  readonly text: string;
}

/** A record that a retention rule removed revisions of a note (shown to the user; never silent). */
export interface PruneRecord {
  readonly at: EpochMs;
  /** Number of revisions removed. */
  readonly count: number;
  /** Their total size in UTF-8 bytes. */
  readonly size: number;
}

/** The revisions of a note, newest first, and the latest pruning records, newest first. */
export interface RevisionHistory {
  readonly revisions: readonly RevisionInfo[];
  readonly pruned: readonly PruneRecord[];
}

/**
 * How long revisions are kept (docs/STORAGE.md §3 Revisions). Every revision younger than `keepAllDays`; then the
 * newest `auto` revision per UTC day until `dailyDays`; after that the newest `auto` revision per week. Revisions of
 * other reasons are not thinned. At most `cap` revisions per note (oldest `auto` ones go first). The newest revision
 * is never removed.
 */
export interface RetentionPolicy {
  readonly keepAllDays: number;
  readonly dailyDays: number;
  readonly cap: number;
}

export interface SaveRevisionOptions {
  /** `auto` (default) or `manual`. */
  readonly reason?: "auto" | "manual" | "before-ai";
  /** Apply this retention policy in the same step (pruned revisions are reported). Absent: nothing is pruned. */
  readonly retention?: RetentionPolicy;
  /**
   * The new revision's authors (`RevisionInfo.authors`); absent or empty records none. Not added to an existing
   * revision when nothing new is saved. Invalid: `invalid-input` (see `checkRevisionAuthors`).
   */
  readonly authors?: readonly RevisionAuthor[];
}

export interface SaveRevisionResult {
  /** The new revision, or the newest existing one when the stored text equals it (`created: false`). */
  readonly revision: RevisionInfo;
  readonly created: boolean;
  /** Revisions removed by `retention`, oldest first. */
  readonly pruned: readonly RevisionInfo[];
}

export interface RestoreRevisionOptions {
  /** Required: the note rev the caller last read. A different stored rev rejects with `conflict`. */
  readonly expectedRev: Rev;
  readonly retention?: RetentionPolicy;
  /** The authors recorded on each revision this call creates (`before-restore` and `restore`); as in `saveRevision`. */
  readonly authors?: readonly RevisionAuthor[];
}

export interface RestoreRevisionResult {
  /** The note after the restore (unchanged when it already had the revision's text). */
  readonly summary: NoteSummary;
  /** `false` when the note already had exactly the revision's text: nothing was written. */
  readonly changed: boolean;
  /** The revision holding the text the restore replaced (new `before-restore`, or the newest one when equal). */
  readonly before: RevisionInfo | null;
  /** The new `restore` revision holding the restored text. */
  readonly restored: RevisionInfo | null;
  readonly pruned: readonly RevisionInfo[];
}

// ---- history ledger (capability `ledger`, docs/LEDGER.md) ----

/** This device's ledger of the vault. */
export interface LedgerStatus {
  /** Revision events are appended now. */
  readonly enabled: boolean;
  /** Chosen when the ledger was first turned on; `null` while this device never had a ledger for the vault. */
  readonly ledgerId: Ulid | null;
  /** `(seq, entryHash)` of the last stored line; `null` without a ledger. */
  readonly head: LedgerHead | null;
  /** `atMs` of the last stored line (for a receipt); `null` without a ledger. */
  readonly headAt: EpochMs | null;
}

/** The whole ledger as stored: every line followed by LF (docs/LEDGER.md 3.1). */
export interface LedgerContents {
  readonly ledgerId: Ulid;
  readonly text: string;
}

/** Where a change came from: this backend instance, or anywhere else. */
export type ChangeOrigin = "local" | "external";

export type NoteChange = "created" | "updated" | "moved" | "trashed" | "restored" | "purged";

export type StorageEvent =
  | {
      readonly kind: "note";
      readonly change: NoteChange;
      readonly id: Ulid;
      /** New rev; `null` after `purged`. */
      readonly rev: Rev | null;
      readonly origin: ChangeOrigin;
    }
  | {
      readonly kind: "group";
      readonly change: "created" | "deleted" | "renamed";
      readonly path: GroupPath;
      /** Old path, for `renamed`. */
      readonly from?: GroupPath;
      readonly origin: ChangeOrigin;
    }
  | {
      readonly kind: "blob";
      readonly change: "put" | "trashed" | "restored";
      readonly noteId: Ulid;
      readonly name: string;
      readonly origin: ChangeOrigin;
    }
  | {
      readonly kind: "vault-file";
      readonly change: "written";
      readonly name: VaultFileName;
      readonly rev: Rev;
      readonly origin: ChangeOrigin;
    }
  | {
      readonly kind: "revision";
      /** `saved`: a new revision (`revisionIds` has its id). `pruned`: a retention rule removed `revisionIds`. */
      readonly change: "saved" | "pruned";
      readonly noteId: Ulid;
      readonly revisionIds: readonly string[];
      readonly origin: ChangeOrigin;
    }
  | {
      /** Too many or unknown external changes: re-list everything. */
      readonly kind: "reset";
      readonly origin: ChangeOrigin;
    };

export type StorageListener = (event: StorageEvent) => void;
export type Unsubscribe = () => void;

/**
 * One vault of notes. All methods are async and reject with `StorageError`
 * (see errors.ts). Ids are accepted in any case and returned upper-case.
 *
 * Data safety: no method deletes a note that is not in the trash. `trash` keeps the
 * text, group and attachments; only `purge` (on a trashed note) removes data.
 */
export interface StorageBackend {
  readonly capabilities: StorageCapabilities;

  /** Summaries of all notes (default) or of the trash. Order is unspecified. */
  list(options?: ListOptions): Promise<NoteSummary[]>;
  /** The note with its exact text; also works for a note in the trash. */
  read(id: string): Promise<NoteRecord>;
  /**
   * Several notes with their exact texts at once (one consistent snapshot where the backend can give one).
   * The result has one entry per requested id, in order: the record, or `null` for an id with no note.
   * Malformed ids reject with `invalid-input`. Used to index many notes without one `read` per note.
   */
  readMany(ids: readonly string[]): Promise<(NoteRecord | null)[]>;
  /**
   * Stores a new note. The id is taken from the text's frontmatter, which must hold a
   * valid ULID not used by any note (trash included).
   */
  create(text: string, options?: CreateOptions): Promise<NoteSummary>;
  /**
   * Stores many new notes, a chunk per commit. Each item follows the rules of `create` (and a text whose id
   * repeats an earlier item of the same call is `already-exists`); the result has one entry per item, in order.
   * A bad item fails alone. When a commit fails (storage full), only the items of that chunk are lost: earlier
   * chunks stay stored, the failed chunk is retried item by item, and once storage is full the remaining items
   * fail with `quota-exceeded` without being tried. Events of a chunk are delivered together after it committed.
   */
  createMany(
    items: readonly CreateManyItem[],
    options?: CreateManyOptions,
  ): Promise<CreateManyResult[]>;
  /**
   * Replaces the text exactly. Content is never validated beyond being well-formed
   * Unicode: invalid or missing frontmatter is stored as given and the id stays.
   * Writing the text that is already stored changes nothing (same rev, no event).
   */
  write(id: string, text: string, options: WriteOptions): Promise<NoteSummary>;
  /** Moves a note to another group; text and id are unchanged. */
  move(id: string, group: GroupPath, options?: MutationOptions): Promise<NoteSummary>;

  /** Moves a note to the trash. This is the only "delete" for notes. */
  trash(id: string, options?: MutationOptions): Promise<NoteSummary>;
  /** Takes a note out of the trash into its group (re-created if needed). */
  restore(id: string, options?: MutationOptions): Promise<NoteSummary>;
  /** Permanently removes a note that is in the trash, with its attachments. Explicit user action only. */
  purge(id: string, options?: MutationOptions): Promise<void>;

  /** All groups, including empty ones and every ancestor, sorted by code unit order. */
  listGroups(): Promise<GroupPath[]>;
  /** Creates a group and its missing ancestors. Existing → no-op. */
  createGroup(path: GroupPath): Promise<void>;
  /** Renames a group; its notes and subgroups move with it. */
  renameGroup(from: GroupPath, to: GroupPath): Promise<void>;
  /** Removes an empty group (no notes outside the trash, no subgroups). */
  deleteGroup(path: GroupPath): Promise<void>;
  /**
   * Deletes a group with its contents the safe way: every note in it or in a subgroup (outside the trash)
   * goes to the trash with one shared `trashedAt` and keeps its text, group and attachments; then the group
   * and its subgroups are removed. `restore` brings each note back into its folder (re-created). Never
   * removes a note. All or nothing where the backend can (docs/STORAGE.md §3 Groups).
   */
  trashGroup(path: GroupPath): Promise<GroupTrashResult>;

  /** Stores an attachment of a note (replaces one with the same name). Needs `capabilities.blobs`. */
  putBlob(
    noteId: string,
    name: string,
    data: Uint8Array,
    options?: PutBlobOptions,
  ): Promise<BlobInfo>;
  /** A copy of the attachment's bytes. */
  getBlob(noteId: string, name: string): Promise<Uint8Array>;
  listBlobs(noteId: string, options?: ListBlobsOptions): Promise<BlobInfo[]>;
  /**
   * Bulk `listBlobs`: the attachments of every note (notes in the trash too) in one call, sorted by note id, then
   * name. Notes without attachments do not appear. Optional: a backend or an older desktop shell without it leaves
   * it out (or rejects `unsupported`); callers fall back to `listBlobs` per note. Needs `capabilities.blobs`.
   */
  listAllBlobs?(options?: ListBlobsOptions): Promise<NoteBlobInfo[]>;
  /**
   * Moves one attachment to the trash: it keeps its bytes, is no longer listed (unless `includeTrashed`) and
   * `getBlob` still reads it. Never removes bytes; they go only with `purge` of the note. The note must exist
   * (it may be in the trash); no such attachment: `not-found`; already in the trash: no change.
   */
  trashBlob(noteId: string, name: string): Promise<BlobInfo>;
  /** Brings an attachment back from the trash (same errors as `trashBlob`; one in use: no change). */
  restoreBlob(noteId: string, name: string): Promise<BlobInfo>;

  /**
   * The exact text of a vault file (`.postapad/<name>`). A missing file rejects with
   * `not-found`. Needs `capabilities.vaultFiles`; names outside the allowlist: `invalid-input`.
   */
  readVaultFile(name: VaultFileName): Promise<VaultFileRecord>;
  /**
   * Creates (`expectedRev: null`) or replaces a vault file with exactly `text`. Content is never
   * validated beyond being well-formed Unicode. Writing the stored text is a no-op (same rev,
   * no event). Creating a file in a folder (`skills/...`) creates the folder.
   */
  writeVaultFile(
    name: VaultFileName,
    text: string,
    options: VaultFileWriteOptions,
  ): Promise<VaultFileRecord>;
  /**
   * Every vault file directly in a folder (`skills`), exact text, sorted by name; a missing folder is an empty list.
   * Needs `capabilities.vaultFiles`.
   */
  listVaultFiles(dir: VaultFileDir): Promise<VaultFileRecord[]>;
  /**
   * Moves a folder vault file (`skills/...`, not `labels.json`) to the vault's own trash: it is no longer listed or
   * readable, its bytes are kept. Needs the rev the caller last read (`conflict` otherwise); a missing file is
   * `not-found`. Emits a `vault-file` event (`written`) with the removed file's rev.
   */
  trashVaultFile(
    name: VaultFileName,
    options: { readonly expectedRev: Rev },
  ): Promise<VaultFileRecord>;

  /**
   * The revisions of a note (newest first) and its pruning records. Works for trashed notes. Needs
   * `capabilities.revisions`.
   */
  listRevisions(noteId: string): Promise<RevisionHistory>;
  /** One revision with its exact text. Unknown revision: `not-found`. */
  readRevision(noteId: string, revisionId: string): Promise<RevisionRecord>;
  /**
   * Snapshots the note's stored text as a new revision, unless it equals the newest revision's text (then that
   * one is returned, `created: false`, nothing changes). Never reads unsaved editor text. A trashed note:
   * `trashed`. With `retention`, prunes in the same step and reports what it removed.
   */
  saveRevision(noteId: string, options?: SaveRevisionOptions): Promise<SaveRevisionResult>;
  /**
   * Writes a revision's text as the note's new text in one step that never overwrites history: the replaced text
   * is kept as a `before-restore` revision and the written text as a new `restore` revision.
   */
  restoreRevision(
    noteId: string,
    revisionId: string,
    options: RestoreRevisionOptions,
  ): Promise<RestoreRevisionResult>;

  /**
   * The ledger's state. Needs `capabilities.ledger`. While it is enabled, `saveRevision`, `restoreRevision`,
   * retention pruning and `purge` append their lines (docs/LEDGER.md 4.3) in the same step as the change they
   * record: if the append fails, the change fails.
   */
  ledgerStatus?(): Promise<LedgerStatus>;
  /**
   * Turns appending on or off. On: a device without a ledger starts one (`genesis`, then a `backfill` line per
   * existing revision); an existing ledger is continued and caught up (docs/LEDGER.md 4.5). Off: appending stops;
   * the ledger is kept. The same state again is a no-op.
   */
  setLedgerEnabled?(enabled: boolean): Promise<LedgerStatus>;
  /** The stored ledger. No ledger yet: `not-found`. */
  readLedger?(): Promise<LedgerContents>;

  /** Subscribes to changes. Events of a mutation are delivered before its promise resolves. */
  watch(listener: StorageListener): Unsubscribe;
  /** Releases resources and listeners. Later calls reject with `unavailable`. */
  close(): Promise<void>;
}
