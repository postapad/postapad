// The git sync state of a vault on the desktop (docs/GIT-SYNC.md section 4): the `SyncState`, the base index and the
// blob id cache in one JSON file per vault in the app's user data folder (`git-state/<vault id>.json`). Main is the
// only reader and writer (one writer); the page reaches it through `github.syncState` and never sees a path. Every
// write is a temp file followed by a rename, so a crash leaves the old or the new file. Nothing here is a secret
// (the token lives in `git-auth.json`), but forgetting a vault deletes its file.
import type { DesktopSyncStateOp } from "@postapad/core";

const VAULT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const MAX_STATE_JSON = 1024 * 1024;
const MAX_BASE_ENTRIES = 500_000;
const MAX_BASE_JSON = 256 * 1024 * 1024;
const MAX_KEYS = 100_000;
const MAX_KEY_LENGTH = 1024;

const OPS: readonly DesktopSyncStateOp[] = [
  "load",
  "save",
  "loadBaseIndex",
  "saveBaseIndex",
  "getBlobIds",
  "putBlobIds",
  "clear",
];

/** `<id>.json`: the state and the blob id cache. `<id>.base.json`: the base index (large, rewritten rarely). */
export type GitStatePart = "state" | "base";

interface Loaded {
  state: unknown;
  /** key to blob id; a Map because a 10k-note vault fills and prunes it often (a big plain object is slow to grow). */
  blobs: Map<string, string>;
  base: { commit: string; entries: unknown[] } | null;
}

/** Where the files live (injected for tests): `read` gives the parsed JSON or `null` when there is none. */
export interface GitStateFiles {
  read(vaultId: string, part: GitStatePart): Promise<unknown>;
  /** Atomic: the old or the new content survives a crash. Resolves when the data is on disk. */
  write(vaultId: string, part: GitStatePart, value: unknown): Promise<void>;
  remove(vaultId: string): Promise<void>;
}

export interface GitSyncStateService {
  /** One operation on the state of the current vault; rejects when no vault is open. */
  call(op: DesktopSyncStateOp, arg: unknown): Promise<unknown>;
  /** Deletes the state files of a vault (the vault was forgotten). */
  forget(vaultId: string): Promise<void>;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const jsonSize = (v: unknown): number => {
  try {
    return JSON.stringify(v).length;
  } catch {
    return Infinity;
  }
};

/** Most fields a base index entry has (path, sha, mode, size, noteId, title) with room to spare. */
const MAX_ENTRY_FIELDS = 8;

/**
 * An upper bound of the JSON size of base index entries, or `Infinity` when an entry is not flat: every field must be a
 * string, number, boolean or null (a nested array or object from the page is refused), and a string counts 6 bytes
 * per character (the worst case of JSON escaping). The exact `JSON.stringify(arg).length` would serialize the whole
 * index once more on main just to check a limit.
 */
const entriesSizeBound = (entries: readonly unknown[]): number => {
  let n = 0;
  for (const e of entries) {
    const values = Object.entries(e as Record<string, unknown>);
    if (values.length > MAX_ENTRY_FIELDS) return Infinity;
    for (const [k, v] of values) {
      n += 16 + k.length * 6;
      if (typeof v === "string") n += v.length * 6;
      else if (typeof v === "number" || typeof v === "boolean" || v === null) n += 24;
      else return Infinity;
    }
  }
  return n;
};

/** The page's call: a known op and an argument that fits it. `null` when refused. */
export function validateSyncStateCall(v: unknown): { op: DesktopSyncStateOp; arg: unknown } | null {
  if (!isObject(v)) return null;
  const keys = Object.keys(v);
  if (keys.some((k) => k !== "op" && k !== "arg")) return null;
  const { op, arg } = v;
  if (typeof op !== "string" || !OPS.includes(op as DesktopSyncStateOp)) return null;
  switch (op as DesktopSyncStateOp) {
    case "load":
    case "clear":
      return arg === undefined ? { op: op as DesktopSyncStateOp, arg: undefined } : null;
    case "save":
      return isObject(arg) && arg.v === 1 && jsonSize(arg) <= MAX_STATE_JSON
        ? { op: "save", arg }
        : null;
    case "loadBaseIndex":
      return typeof arg === "string" && SHA.test(arg) ? { op: "loadBaseIndex", arg } : null;
    case "saveBaseIndex":
      return isObject(arg) &&
        typeof arg.commit === "string" &&
        SHA.test(arg.commit) &&
        Array.isArray(arg.entries) &&
        arg.entries.length <= MAX_BASE_ENTRIES &&
        arg.entries.every(isObject) &&
        entriesSizeBound(arg.entries) <= MAX_BASE_JSON
        ? { op: "saveBaseIndex", arg }
        : null;
    case "getBlobIds":
      return Array.isArray(arg) &&
        arg.length <= MAX_KEYS &&
        arg.every((k) => typeof k === "string" && k.length <= MAX_KEY_LENGTH)
        ? { op: "getBlobIds", arg }
        : null;
    case "putBlobIds":
      return Array.isArray(arg) &&
        arg.length <= MAX_KEYS &&
        arg.every(
          (e) =>
            isObject(e) &&
            typeof e.key === "string" &&
            e.key.length <= MAX_KEY_LENGTH &&
            typeof e.sha === "string" &&
            SHA.test(e.sha),
        )
        ? { op: "putBlobIds", arg }
        : null;
  }
}

function sanitizeMain(raw: unknown): Pick<Loaded, "state" | "blobs"> {
  const out: Pick<Loaded, "state" | "blobs"> = { state: null, blobs: new Map() };
  if (!isObject(raw) || raw.version !== 1) return out;
  if (isObject(raw.state) && raw.state.v === 1) out.state = raw.state;
  // On disk the cache is a list of [key, blob id] pairs, so the writer can serialize it in slices.
  if (Array.isArray(raw.blobs)) {
    for (const p of raw.blobs as unknown[]) {
      if (
        Array.isArray(p) &&
        typeof p[0] === "string" &&
        typeof p[1] === "string" &&
        SHA.test(p[1])
      ) {
        out.blobs.set(p[0], p[1]);
      }
    }
  }
  return out;
}

function sanitizeBase(raw: unknown): Loaded["base"] {
  if (!isObject(raw) || raw.version !== 1) return null;
  return typeof raw.commit === "string" && SHA.test(raw.commit) && Array.isArray(raw.entries)
    ? { commit: raw.commit, entries: raw.entries }
    : null;
}

/** The blob id cache entries whose blob id the base index still lists (a changed file is hashed again anyway). */
export function pruneBlobIds(
  blobs: ReadonlyMap<string, string>,
  entries: readonly unknown[],
): Map<string, string> {
  const live = new Set<string>();
  for (const e of entries) {
    const sha = (e as { sha?: unknown }).sha;
    if (typeof sha === "string") live.add(sha);
  }
  const out = new Map<string, string>();
  for (const [k, sha] of blobs) if (live.has(sha)) out.set(k, sha);
  return out;
}

export function createGitSyncStateService(deps: {
  readonly files: GitStateFiles;
  readonly currentVaultId: () => Promise<string | null>;
}): GitSyncStateService {
  const { files } = deps;
  /** The parsed files of each vault touched in this session; main is their only writer, so they stay current. */
  const cache = new Map<string, Loaded>();
  /** Calls run one after another (per service), so writes are ordered by the queue and never overlap. */
  let tail: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(job: () => Promise<T>): Promise<T> => {
    const run = tail.then(job, job);
    tail = run.catch(() => undefined);
    return run;
  };

  const open = async (vaultId: string): Promise<Loaded> => {
    let f = cache.get(vaultId);
    if (!f) {
      const main = sanitizeMain(await files.read(vaultId, "state"));
      f = { ...main, base: sanitizeBase(await files.read(vaultId, "base")) };
      cache.set(vaultId, f);
    }
    return f;
  };
  const writeMain = (vaultId: string, f: Loaded): Promise<void> =>
    files.write(vaultId, "state", { version: 1, state: f.state, blobs: [...f.blobs] });

  const run = async (op: DesktopSyncStateOp, arg: unknown): Promise<unknown> => {
    const vaultId = await deps.currentVaultId();
    if (vaultId === null || !VAULT_ID.test(vaultId)) throw new Error("No vault is open");
    const f = await open(vaultId);
    try {
      switch (op) {
        case "load":
          return f.state;
        case "save":
          f.state = arg;
          await writeMain(vaultId, f);
          return undefined;
        case "loadBaseIndex":
          return f.base !== null && f.base.commit === arg ? f.base : null;
        case "saveBaseIndex": {
          // One index per vault: the newest replaces the older one, and the cache keeps only what it lists.
          const base = arg as NonNullable<Loaded["base"]>;
          await files.write(vaultId, "base", {
            version: 1,
            commit: base.commit,
            entries: base.entries,
          });
          f.base = base;
          f.blobs = pruneBlobIds(f.blobs, base.entries);
          await writeMain(vaultId, f);
          return undefined;
        }
        case "getBlobIds": {
          const out: Record<string, string> = {};
          for (const k of arg as string[]) {
            const sha = f.blobs.get(k);
            if (sha !== undefined) out[k] = sha;
          }
          return out;
        }
        case "putBlobIds":
          for (const e of arg as { key: string; sha: string }[]) f.blobs.set(e.key, e.sha);
          await writeMain(vaultId, f);
          return undefined;
        case "clear":
          cache.delete(vaultId);
          await files.remove(vaultId);
          return undefined;
      }
    } catch (e) {
      cache.delete(vaultId); // memory may be ahead of the disk: read it again next time
      throw e;
    }
  };

  return {
    call: (op, arg) => enqueue(() => run(op, arg)),
    forget: (vaultId) =>
      VAULT_ID.test(vaultId)
        ? enqueue(async () => {
            cache.delete(vaultId);
            await files.remove(vaultId);
          })
        : Promise.resolve(),
  };
}
