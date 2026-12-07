// Token at rest on the web (docs/GIT-SYNC.md section 9): the token is encrypted with AES-GCM under a key generated as
// non-extractable, and both live in the profile's own IndexedDB database. A copied database file or an export does
// not reveal the token (the key bytes cannot be read out of the browser); script running in the origin can still use
// it, which the CSP and the no-innerHTML rule guard. "Don't remember on this device" keeps it in memory only.
// Never in localStorage, never in the settings export, never in debug info or logs.
import type { RepoTarget, StoredToken, TokenVault } from "@postapad/git-sync";
import { isBranchName, isRepoName, isRepoOwner } from "@postapad/git-sync";

/** What is stored: the key object and the ciphertext; the token itself never is. */
export interface WrappedTokenRecord {
  readonly v: 1;
  /** Non-extractable AES-GCM key (IndexedDB keeps the key object; its bytes cannot be exported). */
  readonly key: CryptoKey;
  readonly iv: Uint8Array;
  readonly data: ArrayBuffer;
  readonly target: RepoTarget;
  readonly expiresAt: number | null;
}

/** One record per profile. The IndexedDB implementation is `secret-store.ts`. */
export interface SecretRecordStore {
  get(): Promise<WrappedTokenRecord | null>;
  put(record: WrappedTokenRecord): Promise<void>;
  delete(): Promise<void>;
}

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

/** Additional data binds the ciphertext to its repository, so a record copied onto another target fails to open. */
const aadFor = (t: RepoTarget): Uint8Array<ArrayBuffer> =>
  enc.encode(`postapad:git-token:v1:${t.owner.toLowerCase()}/${t.name.toLowerCase()}#${t.branch}`);

export async function wrapToken(
  subtle: SubtleCrypto,
  stored: StoredToken,
): Promise<WrappedTokenRecord> {
  const key = await subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aadFor(stored.target) },
    key,
    enc.encode(stored.token),
  );
  return { v: 1, key, iv, data, target: stored.target, expiresAt: stored.expiresAt };
}

function isRecord(r: unknown): r is WrappedTokenRecord {
  if (typeof r !== "object" || r === null) return false;
  const o = r as Partial<Record<keyof WrappedTokenRecord, unknown>>;
  const t = o.target as Partial<RepoTarget> | undefined;
  return (
    o.v === 1 &&
    typeof CryptoKey !== "undefined" &&
    o.key instanceof CryptoKey &&
    o.iv instanceof Uint8Array &&
    o.data instanceof ArrayBuffer &&
    typeof t === "object" &&
    isRepoOwner(t.owner) &&
    isRepoName(t.name) &&
    isBranchName(t.branch) &&
    (o.expiresAt === null || typeof o.expiresAt === "number")
  );
}

/** The token, or `null` when the record is malformed or does not decrypt (tampered, or moved to another target). */
export async function unwrapToken(
  subtle: SubtleCrypto,
  record: unknown,
): Promise<StoredToken | null> {
  if (!isRecord(record)) return null;
  const target: RepoTarget = {
    owner: record.target.owner,
    name: record.target.name,
    branch: record.target.branch,
  };
  try {
    const plain = await subtle.decrypt(
      { name: "AES-GCM", iv: new Uint8Array(record.iv), additionalData: aadFor(target) },
      record.key,
      record.data,
    );
    return { token: dec.decode(plain), target, expiresAt: record.expiresAt };
  } catch {
    return null;
  }
}

/**
 * A `TokenVault` for one profile: remembered tokens are wrapped into `store`; session-only tokens stay in this
 * object. Every save replaces the previous token in both places.
 */
export function createWebTokenVault(
  store: SecretRecordStore,
  subtle: SubtleCrypto,
  /** BroadcastChannel name shared by the profile's windows (`gitTokenChannel`); a save or disconnect here makes the others reread. */
  channelName?: string,
): TokenVault {
  let session: StoredToken | null = null;
  /** The unwrapped remembered token, so IndexedDB is read once per page. */
  let cached: StoredToken | null = null;
  let loaded = false;
  let channel: BroadcastChannel | null = null;
  try {
    if (channelName !== undefined && typeof BroadcastChannel !== "undefined") {
      channel = new BroadcastChannel(channelName);
      channel.onmessage = () => {
        // Another window saved or removed the token: forget what this window unwrapped and read the store again.
        cached = null;
        loaded = false;
      };
    }
  } catch {
    channel = null;
  }
  const announce = (): void => {
    try {
      channel?.postMessage(1);
    } catch {
      /* the channel is closed: nothing to tell */
    }
  };
  return {
    async load() {
      if (session) return session;
      if (loaded) return cached;
      const record = await store.get();
      cached = record === null ? null : await unwrapToken(subtle, record);
      // A record that no longer opens is useless: drop it so the settings page shows "not connected".
      if (record !== null && cached === null) await store.delete();
      loaded = true;
      return cached;
    },
    async save(stored, remember) {
      session = null;
      cached = null;
      if (!remember) {
        await store.delete();
        session = stored;
        loaded = true;
        announce();
        return { sessionOnly: true };
      }
      await store.put(await wrapToken(subtle, stored));
      cached = stored;
      loaded = true;
      announce();
      return { sessionOnly: false };
    },
    sessionOnly: () => session !== null,
    async clear() {
      session = null;
      cached = null;
      loaded = true;
      await store.delete();
      announce();
    },
  };
}

/** A record store kept in memory (tests, and browsers without IndexedDB). */
export function createMemorySecretStore(): SecretRecordStore & {
  peek(): WrappedTokenRecord | null;
} {
  let held: WrappedTokenRecord | null = null;
  return {
    get: () => Promise.resolve(held),
    put: (r) => {
      held = r;
      return Promise.resolve();
    },
    delete: () => {
      held = null;
      return Promise.resolve();
    },
    peek: () => held,
  };
}
