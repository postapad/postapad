// API key registry. Keys are encrypted with the OS keychain (`safeStorage`) and written atomically under userData
// (temp file, fsync, rename). The renderer can ask `has`, `set` and `remove`; there is no getter for it. `read` is for
// the proxy inside main. Only a missing file counts as an empty registry: a file that cannot be read right now (locked
// by a scanner, permissions) refuses every write, so no write can drop the keys it holds.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isAiId } from "@postapad/core";

/** The part of Electron's `safeStorage` the registry uses (a fake in tests). */
export interface KeyCrypto {
  available(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(data: Buffer): string;
}

export interface KeyRegistry {
  has(providerId: string): boolean;
  /**
   * Stores the key bound to `origin`, the provider's base origin at this moment. Throws `keychain-unavailable` when
   * the OS cannot encrypt, and leaves everything as it was on any failure.
   */
  set(providerId: string, key: string, origin: string): void;
  remove(providerId: string): void;
  /**
   * For the proxy only (main process). Never wired to an IPC reply. Returns the key only when it was stored for
   * exactly `origin`; a key set for another origin is never handed out.
   */
  read(providerId: string, origin: string): string | null;
}

export const MAX_KEY_LENGTH = 2048;
export const MAX_KEYS = 100;
/** Printable ASCII without spaces: safe in a header value, which is where a key ends up. */
const KEY_RE = /^[\x21-\x7e]+$/;

export const isValidKey = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_KEY_LENGTH && KEY_RE.test(v);

type Entries = Record<string, { k: string; origin: string }>;

/** Parses the file text; null when it is not a registry. */
function parseEntries(text: string): Entries | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const keys =
    typeof parsed === "object" && parsed !== null && "keys" in parsed
      ? (parsed as { keys: unknown }).keys
      : null;
  if (typeof keys !== "object" || keys === null || Array.isArray(keys)) return null;
  const out: Entries = {};
  for (const [id, v] of Object.entries(keys)) {
    if (!isAiId(id) || typeof v !== "object" || v === null) continue;
    const { k, origin } = v as { k?: unknown; origin?: unknown };
    if (typeof k === "string" && typeof origin === "string") out[id] = { k, origin };
  }
  return out;
}

/**
 * The stored entries, or null when the file exists but cannot be read now. A file that is not a registry (damaged) is
 * kept aside under another name, never deleted, and the registry starts empty.
 */
function loadEntries(file: string): Entries | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    return (err as { code?: unknown }).code === "ENOENT" ? {} : null;
  }
  const entries = parseEntries(text);
  if (entries !== null) return entries;
  try {
    renameSync(file, join(dirname(file), `ai-keys.damaged-${randomBytes(6).toString("hex")}.json`));
  } catch {
    return null;
  }
  return {};
}

export function createKeyRegistry(opts: { file: string; crypto: KeyCrypto }): KeyRegistry {
  const { file, crypto } = opts;
  let cache: Entries | null = null;
  /** Loaded entries; a failed load is not cached, so the next call tries again. */
  const entries = (): Entries | null => (cache ??= loadEntries(file));
  const writable = (): Entries => {
    const cur = entries();
    if (cur === null) throw new Error("store-unreadable");
    return cur;
  };

  const persist = (next: Entries): void => {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = join(dirname(file), `.ai-keys-${randomBytes(6).toString("hex")}.tmp`);
    try {
      const fd = openSync(tmp, "w", 0o600);
      try {
        writeSync(fd, JSON.stringify({ version: 2, keys: next }));
        // On disk before the rename makes it the registry: a crash leaves the old file or the complete new one.
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, file);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        /* nothing to clean up */
      }
      throw err;
    }
    cache = next;
  };

  return {
    has: (id) => {
      const cur = entries();
      return cur !== null && Object.hasOwn(cur, id);
    },
    set(id, key, origin) {
      if (!isAiId(id) || !isValidKey(key) || origin === "") throw new Error("invalid-key");
      if (!crypto.available()) throw new Error("keychain-unavailable");
      const cur = writable();
      if (!Object.hasOwn(cur, id) && Object.keys(cur).length >= MAX_KEYS)
        throw new Error("too-many-keys");
      persist({ ...cur, [id]: { k: crypto.encrypt(key).toString("base64"), origin } });
    },
    remove(id) {
      const cur = writable();
      if (!Object.hasOwn(cur, id)) return;
      persist(Object.fromEntries(Object.entries(cur).filter(([k]) => k !== id)));
    },
    read(id, origin) {
      const cur = entries();
      if (cur === null || !Object.hasOwn(cur, id)) return null;
      const entry = cur[id];
      if (entry?.origin !== origin) return null;
      if (!crypto.available()) return null;
      try {
        const key = crypto.decrypt(Buffer.from(entry.k, "base64"));
        return isValidKey(key) ? key : null;
      } catch {
        return null;
      }
    },
  };
}
