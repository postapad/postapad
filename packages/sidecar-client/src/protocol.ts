// Wire types of the sidecar protocol (docs/SIDECAR.md). Pure TypeScript: no DOM, Node or
// Electron APIs. The same method table types the client and checks requests in Electron main.

import type {
  BlobInfo,
  NoteBlobInfo,
  CreateManyItem,
  GroupPath,
  GroupTrashResult,
  NoteRecord,
  NoteSummary,
  RestoreRevisionResult,
  RetentionPolicy,
  RevisionAuthor,
  RevisionHistory,
  RevisionRecord,
  SaveRevisionResult,
  StorageCapabilities,
  StorageErrorCode,
  StorageEvent,
  VaultFileDir,
  VaultFileName,
  VaultFileRecord,
} from "@postapad/core";
import { revisionAuthorsProblem } from "@postapad/core";

export const SIDECAR_API = 1;

export type ConnId = number;
export type RequestId = number;

export type ProtocolErrorCode =
  | "bad-frame"
  | "bad-params"
  | "too-large"
  | "unknown-method"
  | "not-ready"
  | "cancelled"
  | "internal";
export type WireErrorCode = StorageErrorCode | ProtocolErrorCode;
export type ErrorDetail =
  | "locked"
  | "disk-full"
  | "permission"
  | "vault-missing"
  | "name-too-long"
  | "path-too-long"
  | "note-too-large"
  | "busy"
  | "outcome-unknown"
  | "sidecar-exited"
  | "io";

export interface WireError {
  readonly code: WireErrorCode;
  readonly message: string;
  readonly currentRev?: string | null;
  readonly detail?: ErrorDetail;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Storage event on the wire: no `origin`; the client derives it from `cause`. */
export type WireEvent =
  | DistributiveOmit<StorageEvent, "origin">
  | { readonly kind: "foreign"; readonly change: "changed" };

export interface SidecarCapabilities extends StorageCapabilities {
  readonly textSearch: boolean;
  readonly foreignFiles: boolean;
  /**
   * `saveRevision`/`restoreRevision` take `authors`. Missing on older sidecars, which reject the param: the client
   * then leaves it out (their revisions record no authors).
   */
  readonly revisionAuthors?: boolean;
  /**
   * `saveRevision` takes `reason: "before-ai"`. Missing on older sidecars, which reject the value: the client then
   * sends `manual` (also kept by retention, only labelled differently).
   */
  readonly revisionBeforeAi?: boolean;
  /** Tamper-evident history (`ledger*` methods, docs/LEDGER.md). Missing in older sidecars. */
  readonly ledger?: boolean;
  /**
   * `readLedger`, and `ledgerStatus` that names the ledger while appending is off. Missing on older sidecars: the
   * client then fails `readLedger` with `unsupported`, and the folder vault is verified with `ledgerVerify` only.
   */
  readonly ledgerRead?: boolean;
}

/** Head of a history ledger (docs/LEDGER.md section 3.3). */
export interface LedgerHead {
  readonly seq: number;
  readonly entryHash: string;
}
/** This device's ledger of a folder vault in this sidecar session: appended to now, or before it was turned off. */
export interface LedgerStatus {
  readonly ledgerId: string;
  /** Appending is on. Missing from older sidecars, which answer only while it is on. */
  readonly enabled?: boolean;
  readonly head: LedgerHead;
  /** Time of the head entry (device clock). */
  readonly headAt: number;
  /** "Copy head receipt" line (docs/LEDGER.md section 5.1). */
  readonly receipt: string;
}
export interface LedgerEnableResult {
  readonly status: LedgerStatus;
  /** True when a new ledger was started (genesis and backfill). */
  readonly created: boolean;
  /** Lines appended by the call. */
  readonly appended: number;
}
export interface SidecarLimits {
  readonly maxFrameBytes: number;
  readonly maxNoteBytes: number;
  readonly maxBlobBytes: number;
  readonly maxBatchItems: number;
  readonly maxReadMany: number;
  readonly maxInFlightPerConn: number;
}
export interface HelloResult {
  readonly sidecarApi: number;
  readonly version: string;
  readonly vault: { readonly id: string; readonly name: string; readonly readOnly: boolean };
  readonly capabilities: SidecarCapabilities;
  readonly limits: SidecarLimits;
}

export type ForeignReason =
  | "no-frontmatter"
  | "no-id"
  | "invalid-id"
  | "invalid-frontmatter"
  | "duplicate-id"
  | "invalid-location"
  | "too-large";
export interface ForeignFile {
  readonly path: string;
  readonly reason: ForeignReason;
  readonly textId: string | null;
  readonly size: number;
  readonly modifiedAt: number;
  readonly title: string | null;
  readonly rev: string;
}
export interface ForeignRecord {
  readonly path: string;
  readonly text: string;
  readonly rev: string;
  readonly size: number;
  readonly modifiedAt: number;
  readonly readOnly: "invalid-utf8" | "unsupported-version" | null;
}
export interface VerifyReport {
  readonly checked: number;
  readonly problems: readonly {
    readonly path: string | null;
    readonly kind: string;
    readonly message: string;
  }[];
  readonly changedDuringCheck: boolean;
}

export type CreateManyWireResult =
  { ok: true; note: NoteSummary } | { ok: false; error: WireError };

/** Method name to [params, result]. The single table both main's validator and the client use. */
export interface Methods {
  list: [{ in?: "notes" | "trash" }, NoteSummary[]];
  read: [{ id: string }, NoteRecord];
  readMany: [{ ids: string[] }, (NoteRecord | null)[]];
  create: [{ text: string; group?: GroupPath }, NoteSummary];
  createMany: [{ items: CreateManyItem[]; chunkSize?: number }, CreateManyWireResult[]];
  write: [{ id: string; text: string; expectedRev: string }, NoteSummary];
  move: [{ id: string; group: GroupPath; expectedRev?: string }, NoteSummary];
  trash: [{ id: string; expectedRev?: string }, NoteSummary];
  restore: [{ id: string; expectedRev?: string }, NoteSummary];
  purge: [{ id: string; expectedRev?: string }, null];
  listGroups: [Record<string, never>, GroupPath[]];
  createGroup: [{ path: GroupPath }, null];
  renameGroup: [{ from: GroupPath; to: GroupPath }, null];
  deleteGroup: [{ path: GroupPath }, null];
  trashGroup: [{ path: GroupPath }, GroupTrashResult];
  putBlob: [{ noteId: string; name: string; bytes: string; type?: string }, BlobInfo];
  getBlob: [{ noteId: string; name: string }, { bytes: string }];
  listBlobs: [{ noteId: string; includeTrashed?: boolean }, BlobInfo[]];
  listAllBlobs: [{ includeTrashed?: boolean }, NoteBlobInfo[]];
  trashBlob: [{ noteId: string; name: string }, BlobInfo];
  restoreBlob: [{ noteId: string; name: string }, BlobInfo];
  readVaultFile: [{ name: VaultFileName }, VaultFileRecord];
  writeVaultFile: [
    { name: VaultFileName; text: string; expectedRev: string | null },
    VaultFileRecord,
  ];
  listVaultFiles: [{ dir: VaultFileDir }, VaultFileRecord[]];
  trashVaultFile: [{ name: VaultFileName; expectedRev: string }, VaultFileRecord];
  listRevisions: [{ noteId: string }, RevisionHistory];
  readRevision: [{ noteId: string; revisionId: string }, RevisionRecord];
  saveRevision: [
    {
      noteId: string;
      reason?: "auto" | "manual" | "before-ai";
      retention?: RetentionPolicy;
      authors?: readonly RevisionAuthor[];
    },
    SaveRevisionResult,
  ];
  restoreRevision: [
    {
      noteId: string;
      revisionId: string;
      expectedRev: string;
      retention?: RetentionPolicy;
      authors?: readonly RevisionAuthor[];
    },
    RestoreRevisionResult,
  ];
  verify: [Record<string, never>, VerifyReport];
  searchCandidates: [{ text: string }, { ids: string[] | null }];
  listForeign: [Record<string, never>, ForeignFile[]];
  readForeign: [{ path: string }, ForeignRecord];
  adoptForeign: [{ path: string; text: string; expectedRev: string }, NoteSummary];
  ledgerStatus: [Record<string, never>, LedgerStatus | null];
  ledgerEnable: [{ ledgerId?: string }, LedgerEnableResult];
  ledgerDisable: [Record<string, never>, null];
  ledgerBackfill: [Record<string, never>, LedgerEnableResult];
  /** The result is the vault report of docs/LEDGER.md section 6.6. */
  ledgerVerify: [{ anchors?: string[]; noteIds?: string[] }, unknown];
  /** The ledger file as stored (every line followed by LF); needs capability `ledgerRead`. */
  readLedger: [{ ledgerId?: string }, { ledgerId: string; text: string }];
}
export type MethodName = keyof Methods;

/** Methods a renderer connection may call (main's allowlist). `$` methods are host-only. */
export const RENDERER_METHODS: readonly MethodName[] = [
  "list",
  "read",
  "readMany",
  "create",
  "createMany",
  "write",
  "move",
  "trash",
  "restore",
  "purge",
  "listGroups",
  "createGroup",
  "renameGroup",
  "deleteGroup",
  "trashGroup",
  "putBlob",
  "getBlob",
  "listBlobs",
  "listAllBlobs",
  "trashBlob",
  "restoreBlob",
  "readVaultFile",
  "writeVaultFile",
  "listVaultFiles",
  "trashVaultFile",
  "listRevisions",
  "readRevision",
  "saveRevision",
  "restoreRevision",
  "verify",
  "searchCandidates",
  "listForeign",
  "readForeign",
  "adoptForeign",
  "ledgerStatus",
  "ledgerEnable",
  "ledgerDisable",
  "ledgerBackfill",
  "ledgerVerify",
  "readLedger",
];

/** Methods that may be cancelled with `$cancel`. Mutations never are. */
export const CANCELLABLE_METHODS: readonly MethodName[] = [
  "verify",
  "searchCandidates",
  "listForeign",
];

export interface HostMethods {
  $hello: [{ client: string; accept: { min: number; max: number } }, HelloResult];
  $open: [{ conn: ConnId }, null];
  $close: [{ conn: ConnId }, null];
  $cancel: [{ conn: ConnId; id: RequestId }, null];
  $ping: [Record<string, never>, null];
  $locate: [{ id: string }, { path: string; trashed: boolean }];
  $resolve: [{ path: string }, { id: string | null }];
  /** The desktop's embedded server (remote access); the shell checks the fields, the sidecar only the shape. */
  $serve: [Readonly<Record<string, unknown>>, unknown];
}
export type HostMethodName = keyof HostMethods;

export type AnyMethodName = MethodName | HostMethodName;
export type ParamsOf<M extends AnyMethodName> = M extends MethodName
  ? Methods[M][0]
  : M extends HostMethodName
    ? HostMethods[M][0]
    : never;
export type ResultOf<M extends AnyMethodName> = M extends MethodName
  ? Methods[M][1]
  : M extends HostMethodName
    ? HostMethods[M][1]
    : never;

export interface RequestFrame<M extends AnyMethodName = AnyMethodName> {
  /** Serialized first (the sidecar recovers the id from the frame prefix). */
  readonly id: RequestId;
  readonly conn: ConnId;
  readonly method: M;
  readonly params: ParamsOf<M>;
}

export type SidecarFrame =
  | {
      readonly t: "res";
      readonly id: RequestId;
      readonly conn: ConnId;
      readonly ok: true;
      readonly result: unknown;
    }
  | {
      readonly t: "res";
      readonly id: RequestId | null;
      readonly conn: ConnId | null;
      readonly ok: false;
      readonly error: WireError;
    }
  | { readonly t: "evt"; readonly cause: ConnId; readonly event: WireEvent }
  | {
      readonly t: "progress";
      readonly id: RequestId;
      readonly conn: ConnId;
      readonly handled: number;
      readonly total: number;
    }
  /**
   * Only before the first `$hello` answer: `done` of `total` files of the vault are accounted for.
   * `total` 0 is a liveness frame: the open is still working (trash pass, stat walk, index load) and
   * there is no count yet.
   */
  | { readonly t: "opening"; readonly done: number; readonly total: number }
  | {
      readonly t: "status";
      readonly vault: "ok" | "missing" | "read-only";
      readonly watcher: "ok" | "degraded" | "off";
    };

/** Frames the host itself adds on the renderer channel (never written by the sidecar). */
export interface HostFrame {
  readonly t: "link";
  /** `dead`: the host gave up (too many crashes, API mismatch, fatal exit); no `up` will follow. */
  readonly state: "up" | "down" | "dead";
  readonly epoch: number;
}

/** Transport the client is given (preload channel in the app, Node stdio in tests). */
export interface RpcTransport {
  /** Sends a request frame; the response arrives through `onFrame`. Never throws for remote errors. */
  send(frame: RequestFrame): void;
  /**
   * Listens for frames, called synchronously in arrival order. The transport must deliver one connection's
   * frames on one ordered channel (events and responses together).
   */
  onFrame(listener: (frame: SidecarFrame | HostFrame) => void): () => void;
  /**
   * Asks the host to cancel request `id` of `conn` (a `$cancel`). Optional: without it the client sends a
   * `$cancel` request frame itself, which only a host transport (not a renderer) may do.
   */
  cancel?(conn: ConnId, id: RequestId): void;
}

// ---- encoding and validation ----

/** Serializes a request as one NDJSON line: `id` first, newline-terminated. */
export function encodeRequest(frame: RequestFrame): string {
  return (
    JSON.stringify({ id: frame.id, conn: frame.conn, method: frame.method, params: frame.params }) +
    "\n"
  );
}

/** True when `text` has no lone surrogate (the wire carries only well-formed Unicode). */
export function isWellFormed(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
      else return false;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}

/** True when every string in `value` (keys included) is well-formed Unicode. */
export function allStringsWellFormed(value: unknown): boolean {
  if (typeof value === "string") return isWellFormed(value);
  if (Array.isArray(value)) return value.every(allStringsWellFormed);
  if (value !== null && typeof value === "object") {
    return Object.entries(value).every(([k, v]) => isWellFormed(k) && allStringsWellFormed(v));
  }
  return true;
}

export function utf8Bytes(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

type Kind =
  | "ulid"
  | "str"
  | "text"
  | "path"
  | "rev"
  | "revOrNull"
  | "bool"
  | "chunk"
  | "retention"
  | "ids"
  | "items"
  | "base64"
  | "vaultFile"
  | "vaultDir"
  | "reason"
  | "authors"
  | "scope"
  | "int";

const SKILL_FILE_RE = /^skills\/([a-z0-9][a-z0-9-]{0,39})\.md$/;
const SKILL_FILE_NAME = {
  test: (v: string): boolean => {
    const m = SKILL_FILE_RE.exec(v);
    return m !== null && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(m[1]!);
  },
};

/** `?` suffix = optional. */
const SCHEMA: Record<MethodName, Record<string, Kind | `${Kind}?`>> = {
  list: { in: "scope?" },
  read: { id: "ulid" },
  readMany: { ids: "ids" },
  create: { text: "text", group: "path?" },
  createMany: { items: "items", chunkSize: "chunk?" },
  write: { id: "ulid", text: "text", expectedRev: "rev" },
  move: { id: "ulid", group: "path", expectedRev: "rev?" },
  trash: { id: "ulid", expectedRev: "rev?" },
  restore: { id: "ulid", expectedRev: "rev?" },
  purge: { id: "ulid", expectedRev: "rev?" },
  listGroups: {},
  createGroup: { path: "path" },
  renameGroup: { from: "path", to: "path" },
  deleteGroup: { path: "path" },
  trashGroup: { path: "path" },
  putBlob: { noteId: "ulid", name: "path", bytes: "base64", type: "str?" },
  getBlob: { noteId: "ulid", name: "path" },
  listBlobs: { noteId: "ulid", includeTrashed: "bool?" },
  listAllBlobs: { includeTrashed: "bool?" },
  trashBlob: { noteId: "ulid", name: "path" },
  restoreBlob: { noteId: "ulid", name: "path" },
  readVaultFile: { name: "vaultFile" },
  writeVaultFile: { name: "vaultFile", text: "text", expectedRev: "revOrNull" },
  listVaultFiles: { dir: "vaultDir" },
  trashVaultFile: { name: "vaultFile", expectedRev: "rev" },
  listRevisions: { noteId: "ulid" },
  readRevision: { noteId: "ulid", revisionId: "str" },
  saveRevision: {
    noteId: "ulid",
    reason: "reason?",
    retention: "retention?",
    authors: "authors?",
  },
  restoreRevision: {
    noteId: "ulid",
    revisionId: "str",
    expectedRev: "rev",
    retention: "retention?",
    authors: "authors?",
  },
  verify: {},
  searchCandidates: { text: "str" },
  listForeign: {},
  readForeign: { path: "path" },
  adoptForeign: { path: "path", text: "text", expectedRev: "rev" },
  ledgerStatus: {},
  ledgerEnable: { ledgerId: "ulid?" },
  ledgerDisable: {},
  ledgerBackfill: {},
  ledgerVerify: { anchors: "ids?", noteIds: "ids?" },
  readLedger: { ledgerId: "ulid?" },
};

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
/**
 * Padded standard base64. A loop, not one regular expression over the whole text: `(?:[A-Za-z0-9+/]{4})*` overflows
 * the engine's stack on a few MB (a photo), which made every large attachment fail.
 */
function isBase64(v: string): boolean {
  const n = v.length;
  if (n % 4 !== 0) return false;
  const pad = n > 0 && v.charCodeAt(n - 1) === 61 ? (v.charCodeAt(n - 2) === 61 ? 2 : 1) : 0;
  for (let i = 0; i < n - pad; i++) {
    const c = v.charCodeAt(i);
    const ok =
      (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47;
    if (!ok) return false;
  }
  return true;
}
function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function hasOnly(obj: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(obj).every((k) => keys.includes(k));
}

/** A retention number as the sidecar reads it: an integer from 0 to 2^32 - 1. */
function retentionNumber(v: unknown): boolean {
  return Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= 4_294_967_295;
}

function checkKind(kind: Kind, v: unknown, limits: SidecarLimits): string | null {
  switch (kind) {
    case "ulid":
      return typeof v === "string" && ULID.test(v) ? null : "expected an id";
    case "str":
      return typeof v === "string" ? null : "expected a string";
    case "text":
      if (typeof v !== "string") return "expected a string";
      return utf8Bytes(v) <= limits.maxNoteBytes ? null : "text too large";
    case "path":
      if (typeof v !== "string") return "expected a string";
      if (v.includes("\\") || v.includes(":") || hasControl(v)) return "invalid characters in path";
      if (v.startsWith("/")) return "absolute path";
      return v.split("/").some((seg) => seg === "." || seg === "..") ? "dot segment in path" : null;
    case "rev":
      return typeof v === "string" && v.length <= 64 ? null : "expected a rev";
    case "revOrNull":
      return v === null || (typeof v === "string" && v.length <= 64)
        ? null
        : "expected a rev or null";
    case "bool":
      return typeof v === "boolean" ? null : "expected a boolean";
    case "int":
      return Number.isSafeInteger(v) ? null : "expected an integer";
    case "chunk":
      return Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= 1000
        ? null
        : "chunkSize must be 1 to 1000";
    case "retention":
      return isRecord(v) &&
        hasOnly(v, ["keepAllDays", "dailyDays", "cap"]) &&
        retentionNumber(v.keepAllDays) &&
        retentionNumber(v.dailyDays) &&
        retentionNumber(v.cap)
        ? null
        : "invalid retention";
    case "ids":
      if (!Array.isArray(v) || v.length > limits.maxReadMany) return "expected a list of ids";
      return v.every((x) => typeof x === "string") ? null : "expected a list of ids";
    case "items":
      if (!Array.isArray(v) || v.length > limits.maxBatchItems) return "expected a list of items";
      return v.every(
        (x) =>
          isRecord(x) &&
          hasOnly(x, ["text", "group"]) &&
          typeof x.text === "string" &&
          (x.group === undefined || typeof x.group === "string"),
      )
        ? null
        : "invalid item";
    case "base64":
      if (typeof v !== "string" || !isBase64(v)) return "expected base64";
      return (v.length / 4) * 3 <= limits.maxBlobBytes + 3 ? null : "attachment too large";
    case "vaultFile":
      return v === "labels.json" || (typeof v === "string" && SKILL_FILE_NAME.test(v))
        ? null
        : "unknown vault file";
    case "vaultDir":
      return v === "skills" || v === "skills-removed" ? null : "unknown vault folder";
    case "reason":
      return v === "auto" || v === "manual" || v === "before-ai" ? null : "invalid reason";
    case "authors":
      return revisionAuthorsProblem(v);
    case "scope":
      return v === "notes" || v === "trash" ? null : "invalid scope";
  }
}

/** Shape check of a renderer request's params. Returns an error message, or null when acceptable. */
export function validateParams(
  method: string,
  params: unknown,
  limits: SidecarLimits,
): string | null {
  if (!Object.hasOwn(SCHEMA, method)) return "unknown method";
  const schema = SCHEMA[method as MethodName];
  if (!isRecord(params)) return "params must be an object";
  for (const key of Object.keys(params)) {
    if (!Object.hasOwn(schema, key)) return `unknown field ${key}`;
  }
  for (const [key, spec] of Object.entries(schema)) {
    const optional = spec.endsWith("?");
    const kind = (optional ? spec.slice(0, -1) : spec) as Kind;
    const value = params[key];
    if (value === undefined) {
      if (!optional) return `missing field ${key}`;
      continue;
    }
    const problem = checkKind(kind, value, limits);
    if (problem !== null) return `${key}: ${problem}`;
  }
  return allStringsWellFormed(params) ? null : "strings must be well-formed Unicode";
}

/** The default limits, used until `$hello` reports the real ones and by offline validation. */
export const DEFAULT_LIMITS: SidecarLimits = {
  maxFrameBytes: 67_108_864,
  maxNoteBytes: 16_777_216,
  maxBlobBytes: 33_554_432,
  maxBatchItems: 1000,
  maxReadMany: 1000,
  maxInFlightPerConn: 256,
};

export interface RequestRejection {
  readonly code: "bad-frame" | "bad-params" | "too-large" | "unknown-method";
  readonly id: number | null;
}

const ID_PREFIX = /^\{"id":(\d+),/;
const MAX_ID = Number.MAX_SAFE_INTEGER;

/**
 * Checks one raw request line the way the sidecar does and returns the frame, or the error code and the
 * recovered id. Used by tests against the shared invalid-frame fixtures and by Electron main.
 */
export function decodeRequestLine(
  line: string,
  limits: SidecarLimits = DEFAULT_LIMITS,
): { ok: true; frame: RequestFrame } | ({ ok: false } & RequestRejection) {
  const prefix = ID_PREFIX.exec(line);
  const recovered = prefix ? Number(prefix[1]) : null;
  const id =
    recovered !== null && Number.isSafeInteger(recovered) && recovered >= 1 ? recovered : null;
  if (utf8Bytes(line) + 1 > limits.maxFrameBytes) return { ok: false, code: "too-large", id };
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { ok: false, code: "bad-frame", id };
  }
  // A lone surrogate escape makes the frame unparseable for the sidecar.
  if (!allStringsWellFormed(value)) return { ok: false, code: "bad-frame", id };
  if (
    !isRecord(value) ||
    !hasOnly(value, ["id", "conn", "method", "params"]) ||
    !Number.isSafeInteger(value.id) ||
    (value.id as number) < 1 ||
    !Number.isSafeInteger(value.conn) ||
    (value.conn as number) < 0 ||
    (value.conn as number) > 2_147_483_647 ||
    typeof value.method !== "string" ||
    (value.params !== undefined && !isRecord(value.params))
  ) {
    return { ok: false, code: "bad-frame", id };
  }
  // A missing `params` means `{}`, as in the sidecar.
  const frame = {
    id: value.id,
    conn: value.conn,
    method: value.method,
    params: value.params ?? {},
  };
  const method = value.method;
  if (method.startsWith("$")) {
    if (value.conn !== 0 || !isHostMethod(method)) return { ok: false, code: "unknown-method", id };
    if (!hostParamsValid(method, frame.params)) return { ok: false, code: "bad-params", id };
    return { ok: true, frame: frame as unknown as RequestFrame };
  }
  if (!Object.hasOwn(SCHEMA, method)) return { ok: false, code: "unknown-method", id };
  if (validateParams(method, frame.params, limits) !== null)
    return { ok: false, code: "bad-params", id };
  return { ok: true, frame: frame as unknown as RequestFrame };
}

const MAX_CONN = 2_147_483_647;
const MAX_U32 = 4_294_967_295;
function intIn(v: unknown, min: number, max: number): boolean {
  return Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max;
}

/** The sidecar's checks of host-method params (exact keys and ranges). */
function hostParamsValid(method: HostMethodName, p: Record<string, unknown>): boolean {
  const only = (keys: readonly string[]) =>
    hasOnly(p, keys) && keys.every((k) => Object.hasOwn(p, k));
  switch (method) {
    case "$hello":
      return (
        only(["client", "accept"]) &&
        typeof p.client === "string" &&
        isRecord(p.accept) &&
        hasOnly(p.accept, ["min", "max"]) &&
        intIn(p.accept.min, 0, MAX_U32) &&
        intIn(p.accept.max, 0, MAX_U32)
      );
    case "$open":
    case "$close":
      return only(["conn"]) && intIn(p.conn, 1, MAX_CONN);
    case "$cancel":
      return only(["conn", "id"]) && intIn(p.conn, 0, MAX_CONN) && intIn(p.id, 1, MAX_ID);
    case "$ping":
      return only([]);
    case "$locate":
      return only(["id"]) && typeof p.id === "string";
    case "$resolve":
      return only(["path"]) && typeof p.path === "string";
    case "$serve":
      return typeof p.op === "string";
  }
}

const HOST_METHODS: readonly string[] = [
  "$hello",
  "$open",
  "$close",
  "$cancel",
  "$ping",
  "$locate",
  "$resolve",
  "$serve",
];
function isHostMethod(name: string): name is HostMethodName {
  return HOST_METHODS.includes(name);
}

/**
 * Parses one sidecar line into a frame, or returns null when it is not a valid sidecar frame (tag, field
 * types). The caller treats null as a protocol violation.
 */
export function decodeSidecarFrame(line: string): SidecarFrame | null {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(v)) return null;
  switch (v.t) {
    case "res":
      if (v.ok === true) {
        return Number.isSafeInteger(v.id) && Number.isSafeInteger(v.conn) && "result" in v
          ? (v as unknown as SidecarFrame)
          : null;
      }
      return v.ok === false &&
        (v.id === null || Number.isSafeInteger(v.id)) &&
        (v.conn === null || Number.isSafeInteger(v.conn)) &&
        isRecord(v.error) &&
        typeof v.error.code === "string" &&
        typeof v.error.message === "string" &&
        (v.error.currentRev === undefined ||
          v.error.currentRev === null ||
          typeof v.error.currentRev === "string") &&
        (v.error.detail === undefined || typeof v.error.detail === "string")
        ? (v as unknown as SidecarFrame)
        : null;
    case "evt":
      return Number.isSafeInteger(v.cause) && isWireEvent(v.event)
        ? (v as unknown as SidecarFrame)
        : null;
    case "progress":
      return Number.isSafeInteger(v.id) &&
        Number.isSafeInteger(v.conn) &&
        Number.isSafeInteger(v.handled) &&
        Number.isSafeInteger(v.total)
        ? (v as unknown as SidecarFrame)
        : null;
    case "opening":
      return Number.isSafeInteger(v.done) && Number.isSafeInteger(v.total)
        ? (v as unknown as SidecarFrame)
        : null;
    case "status":
      return VAULT_STATES.includes(v.vault as string) &&
        WATCHER_STATES.includes(v.watcher as string)
        ? (v as unknown as SidecarFrame)
        : null;
    default:
      return null;
  }
}

const VAULT_STATES: readonly string[] = ["ok", "missing", "read-only"];
const WATCHER_STATES: readonly string[] = ["ok", "degraded", "off"];

function optionalString(v: unknown): boolean {
  return v === undefined || v === null || typeof v === "string";
}

/** The fields the sidecar's typed event has for each kind (extra fields are ignored, as in Rust). */
function isWireEvent(e: unknown): boolean {
  if (!isRecord(e)) return false;
  const str = (k: string) => typeof e[k] === "string";
  switch (e.kind) {
    case "note":
      return str("change") && str("id") && optionalString(e.rev);
    case "group":
      return str("change") && str("path") && optionalString(e.from);
    case "blob":
      return str("change") && str("noteId") && str("name");
    case "vault-file":
      return str("change") && str("name") && str("rev");
    case "revision":
      return (
        str("change") &&
        str("noteId") &&
        Array.isArray(e.revisionIds) &&
        e.revisionIds.every((x) => typeof x === "string")
      );
    case "reset":
      return true;
    case "foreign":
      return str("change");
    default:
      return false;
  }
}
