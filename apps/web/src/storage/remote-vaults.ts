// The Postapad servers the user added and the vaults this device joined on them, in localStorage
// `postapad:remote-vaults`. Public data only: server addresses, each server's pinned key and fingerprint, vault ids,
// roles and this device's id on the server. The device's private key stays in the sealed identity store
// (share/identity.ts) and invite codes are never stored. A server address is configuration the user typed; the
// connect lock admits its origins only while it is in this list, as read at startup (an address added later needs a
// reload before the app may contact it).
import { optionalGlobal } from "../optional-env";
import { normalizeServerUrl } from "../net/server/origins";

export const REMOTE_VAULTS_KEY = "postapad:remote-vaults";
/** At most this many server addresses (each one is a connect-lock entry). */
export const MAX_SERVERS = 16;

export interface RemoteServerRecord {
  /** Canonical base address (`normalizeServerUrl`). */
  readonly url: string;
  readonly addedAt: number;
}

export interface RemoteVaultRecord {
  /** Canonical base address of the server. */
  readonly url: string;
  /** The server's Noise public key, pinned when this device redeemed its invite (64 hex digits). */
  readonly serverKey: string;
  readonly fingerprint: string;
  /** The vault id on the server. */
  readonly vault: string;
  readonly role: string;
  /** This device's id on that server. */
  readonly deviceId: string;
  readonly addedAt: number;
}

interface Stored {
  v: 1;
  servers: RemoteServerRecord[];
  vaults: RemoteVaultRecord[];
}

const EMPTY: Stored = { v: 1, servers: [], vaults: [] };
const listeners = new Set<() => void>();

function str(v: unknown, max = 512): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= max;
}

function parse(text: string | null): Stored {
  if (text === null) return EMPTY;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return EMPTY;
  }
  const r = raw as Partial<Stored> | null;
  if (r?.v !== 1 || !Array.isArray(r.servers) || !Array.isArray(r.vaults)) return EMPTY;
  const servers: RemoteServerRecord[] = [];
  for (const s of r.servers as unknown[]) {
    const x = s as Partial<RemoteServerRecord> | null;
    const url = typeof x?.url === "string" ? normalizeServerUrl(x.url) : null;
    if (url && typeof x?.addedAt === "number" && !servers.some((e) => e.url === url))
      servers.push({ url, addedAt: x.addedAt });
  }
  const vaults: RemoteVaultRecord[] = [];
  for (const s of r.vaults as unknown[]) {
    const x = s as Partial<RemoteVaultRecord> | null;
    const url = typeof x?.url === "string" ? normalizeServerUrl(x.url) : null;
    if (
      url &&
      str(x?.serverKey, 64) &&
      /^[0-9a-f]{64}$/.test(x.serverKey) &&
      str(x.fingerprint, 64) &&
      str(x.vault, 64) &&
      str(x.role, 16) &&
      str(x.deviceId, 64) &&
      typeof x.addedAt === "number"
    ) {
      vaults.push({
        url,
        serverKey: x.serverKey,
        fingerprint: x.fingerprint,
        vault: x.vault,
        role: x.role,
        deviceId: x.deviceId,
        addedAt: x.addedAt,
      });
    }
  }
  return { v: 1, servers, vaults };
}

function read(): Stored {
  try {
    return parse(optionalGlobal.localStorage?.getItem(REMOTE_VAULTS_KEY) ?? null);
  } catch {
    return EMPTY;
  }
}

function write(s: Stored): boolean {
  try {
    const store = optionalGlobal.localStorage;
    if (!store) return false;
    store.setItem(REMOTE_VAULTS_KEY, JSON.stringify(s));
  } catch {
    return false;
  }
  listeners.forEach((fn) => {
    fn();
  });
  return true;
}

export function listServers(): readonly RemoteServerRecord[] {
  return read().servers;
}

export function listRemoteVaults(): readonly RemoteVaultRecord[] {
  return read().vaults;
}

/** Addresses of every server the user added (the connect lock's source). */
export function remoteServerUrls(): string[] {
  return read().servers.map((s) => s.url);
}

export type AddServerResult = "added" | "duplicate" | "invalid" | "full" | "unsaved";

/** Adds a server address the user typed. Its origins are admitted after the next reload. */
export function addServer(
  raw: string,
  now: number = Date.now(),
): { result: AddServerResult; url: string | null } {
  const url = normalizeServerUrl(raw);
  if (!url) return { result: "invalid", url: null };
  const s = read();
  if (s.servers.some((x) => x.url === url)) return { result: "duplicate", url };
  if (s.servers.length >= MAX_SERVERS) return { result: "full", url };
  const ok = write({ ...s, servers: [...s.servers, { url, addedAt: now }] });
  return { result: ok ? "added" : "unsaved", url };
}

/** Removes a server and every vault joined on it. The data on the server is untouched. */
export function removeServer(url: string): void {
  const s = read();
  write({
    v: 1,
    servers: s.servers.filter((x) => x.url !== url),
    vaults: s.vaults.filter((x) => x.url !== url),
  });
}

/** Remembers a joined vault (after a redeemed invite); replaces the record of the same server and vault. */
export function saveRemoteVault(record: RemoteVaultRecord): boolean {
  const url = normalizeServerUrl(record.url);
  if (!url) return false;
  const s = read();
  if (!s.servers.some((x) => x.url === url)) return false;
  const rest = s.vaults.filter((x) => !(x.url === url && x.vault === record.vault));
  return write({ ...s, vaults: [...rest, { ...record, url }] });
}

/** Forgets a joined vault on this device (the vault and this device's membership on the server stay). */
export function forgetRemoteVault(url: string, vault: string): void {
  const s = read();
  write({ ...s, vaults: s.vaults.filter((x) => !(x.url === url && x.vault === vault)) });
}

export function subscribeRemoteVaults(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
