// The app side of remote vaults (no UI): browser links from net/server, the lazily loaded device crypto, this device's
// sharing identity as its server identity, the saved records, and the connect-lock check. The "Connect to vault" UI
// calls these; the backend itself is remote-backend.ts.
//
// Flow: `addServer(url)` (remote-vaults.ts) → reload when `serverNeedsReload(url)` → `probeServer(url)` shows the
// fingerprint → `joinServerVault(...)` with the invite code → `openRemoteVault(record)`.
import { keyFromHex, keyToHex, sameFingerprint, type WsDirectOpening } from "@postapad/protocol";
import { needsReloadFor } from "../net/connect-lock";
import { serverEndpoints } from "../net/server/origins";
import { connectServerLink, fetchServerInfo } from "../net/server/socket";
import { loadDeviceCrypto } from "../share/crypto/loader";
import { deviceIdentity } from "../share/identity";
import {
  RemoteServerError,
  checkServerInfo,
  openRemoteBackend,
  redeemServerInvite,
  type RemoteBackend,
  type RemoteDeps,
} from "./remote-backend";
import { listServers, saveRemoteVault, type RemoteVaultRecord } from "./remote-vaults";

/** The server's origins were not admitted when this page started: it must reload before contacting the server. */
export function serverNeedsReload(url: string): boolean {
  const e = serverEndpoints(url);
  return e === null || e.origins.some((o) => needsReloadFor(o));
}

function checkReachable(url: string): string {
  const e = serverEndpoints(url);
  if (!e || !listServers().some((s) => s.url === e.base))
    throw new RemoteServerError("unreachable", "add the server first");
  if (serverNeedsReload(e.base))
    throw new RemoteServerError("unreachable", "reload the app to connect to this server");
  return e.base;
}

const randomBytes = (n: number): Uint8Array => globalThis.crypto.getRandomValues(new Uint8Array(n));

/** Links, crypto, clock and randomness for one server. */
export async function appRemoteDeps(url: string): Promise<RemoteDeps> {
  const base = checkReachable(url);
  const crypto = await loadDeviceCrypto();
  return {
    crypto,
    connect: (opening: WsDirectOpening) => connectServerLink(base, opening),
    fetchInfo: () => fetchServerInfo(base),
    clock: {
      now: () => Date.now(),
      setTimer: (fn, ms) => {
        const h = setTimeout(fn, ms);
        return () => {
          clearTimeout(h);
        };
      },
    },
    randomBytes,
    random: () => randomBytes(4).reduce((a, b) => a * 256 + b, 0) / 2 ** 32,
  };
}

export interface ProbedServer {
  /** Canonical base address. */
  readonly url: string;
  readonly publicKey: Uint8Array;
  /** Computed here from the key; show it so the user can compare it with the one given with the invite. */
  readonly fingerprint: string;
  /** The same key as hex, to carry from the check step into the join step. */
  readonly serverKey: string;
}

/** Asks an added server who it is (`/v1/info`) and checks versions and, when given, the expected fingerprint. */
export async function probeServer(
  url: string,
  expectedFingerprint?: string,
): Promise<ProbedServer> {
  const base = checkReachable(url);
  let info;
  try {
    info = await fetchServerInfo(base);
  } catch {
    throw new RemoteServerError("unreachable", "the server cannot be reached");
  }
  const crypto = await loadDeviceCrypto();
  const checked = checkServerInfo(info, crypto, expectedFingerprint);
  return { url: base, ...checked, serverKey: keyToHex(checked.publicKey) };
}

export interface JoinOptions {
  /** The server address (already added and admitted). */
  url: string;
  /** The invite code; used once and never stored. */
  code: string;
  /** The fingerprint given with the invite, if any (strongly recommended: it pins the right server). */
  expectedFingerprint?: string;
  /**
   * The server key (hex) the user was shown at the check step. When given, this exact key is pinned and the server
   * is not asked again, so a server that answers differently the second time is refused by the handshake.
   */
  verifiedKey?: string;
  /** This device's name as the server's members list shows it. */
  name: string;
  person?: string;
}

/** The key shown at the check step, re-validated locally (no second request to the server). */
async function pinVerified(o: JoinOptions, verifiedKey: string): Promise<ProbedServer> {
  const base = checkReachable(o.url);
  const publicKey = keyFromHex(verifiedKey);
  if (!publicKey) throw new RemoteServerError("wrong-server", "the verified server key is damaged");
  const crypto = await loadDeviceCrypto();
  const fingerprint = crypto.fingerprint(publicKey);
  if (o.expectedFingerprint !== undefined && !sameFingerprint(fingerprint, o.expectedFingerprint))
    throw new RemoteServerError("wrong-server", "the server's fingerprint is not the expected one");
  return { url: base, publicKey, fingerprint, serverKey: verifiedKey };
}

/**
 * Redeems an invite with this device's identity (created now if this device has none yet) and remembers every vault
 * the device is a member of on that server. Returns those records.
 */
export async function joinServerVault(o: JoinOptions): Promise<RemoteVaultRecord[]> {
  const server =
    o.verifiedKey === undefined
      ? await probeServer(o.url, o.expectedFingerprint)
      : await pinVerified(o, o.verifiedKey);
  const keys = await deviceIdentity().ensure();
  const deps = await appRemoteDeps(server.url);
  const result = await redeemServerInvite(deps, keys, {
    serverPublic: server.publicKey,
    code: o.code,
    name: o.name,
    ...(o.person !== undefined ? { person: o.person } : {}),
  });
  const now = Date.now();
  const records: RemoteVaultRecord[] = Object.entries(result.vaults).map(([vault, role]) => ({
    url: server.url,
    serverKey: keyToHex(server.publicKey),
    fingerprint: server.fingerprint,
    vault,
    role,
    deviceId: result.deviceId,
    addedAt: now,
  }));
  for (const r of records) saveRemoteVault(r);
  return records;
}

/** Opens a joined vault. Rejects with `RemoteServerError` (`unreachable`, `unknown-device`, `denied`, ...). */
export async function openRemoteVault(record: RemoteVaultRecord): Promise<RemoteBackend> {
  const serverPublic = keyFromHex(record.serverKey);
  if (!serverPublic) throw new RemoteServerError("wrong-server", "the saved server key is damaged");
  const keys = await deviceIdentity().loadKeys();
  // Without the identity that joined, the server does not know this device any more.
  if (!keys) throw new RemoteServerError("unknown-device", "this device has no server identity");
  const deps = await appRemoteDeps(record.url);
  return openRemoteBackend(deps, keys, { serverPublic, vault: record.vault });
}
