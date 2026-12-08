// The vaults this device joined on paired home computers (remote access through the relay), in localStorage
// `postapad:peer-vaults`. Public data only: which paired device, the vault id and role. The pairing record (devices-store)
// holds the device's key; nothing secret is stored here. A tab opens one of them with `url` = `peerUrl(deviceId)` in the
// remote choice, so the banner, the profile menu and the reload flow treat it like any remote vault.
import { optionalGlobal } from "../optional-env";

export const PEER_VAULTS_KEY = "postapad:peer-vaults";
/** Prefix of the `url` a remote choice uses for a paired home. */
export const PEER_URL_PREFIX = "peer:";

export interface PeerVaultRecord {
  /** The paired device (the home computer) the vault is reached through. */
  readonly deviceId: string;
  /** The home computer's name as paired (for display). */
  readonly deviceName: string;
  /** The vault id on the home computer's server. */
  readonly vault: string;
  readonly role: string;
  readonly addedAt: number;
}

export const peerUrl = (deviceId: string): string => PEER_URL_PREFIX + deviceId;
export const isPeerUrl = (url: string): boolean => url.startsWith(PEER_URL_PREFIX);
export const peerDeviceOf = (url: string): string => url.slice(PEER_URL_PREFIX.length);

const listeners = new Set<() => void>();

function parse(text: string | null): PeerVaultRecord[] {
  if (text === null) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: PeerVaultRecord[] = [];
  for (const x of raw as unknown[]) {
    const r = x as Partial<PeerVaultRecord> | null;
    if (
      typeof r?.deviceId === "string" &&
      r.deviceId.length > 0 &&
      r.deviceId.length <= 64 &&
      typeof r.deviceName === "string" &&
      typeof r.vault === "string" &&
      r.vault.length > 0 &&
      r.vault.length <= 64 &&
      typeof r.role === "string" &&
      typeof r.addedAt === "number"
    )
      out.push({
        deviceId: r.deviceId,
        deviceName: r.deviceName.slice(0, 100),
        vault: r.vault,
        role: r.role,
        addedAt: r.addedAt,
      });
  }
  return out;
}

export function listPeerVaults(): readonly PeerVaultRecord[] {
  try {
    return parse(optionalGlobal.localStorage?.getItem(PEER_VAULTS_KEY) ?? null);
  } catch {
    return [];
  }
}

function write(list: readonly PeerVaultRecord[]): boolean {
  try {
    const store = optionalGlobal.localStorage;
    if (!store) return false;
    store.setItem(PEER_VAULTS_KEY, JSON.stringify(list));
  } catch {
    return false;
  }
  listeners.forEach((fn) => {
    fn();
  });
  return true;
}

/** Remembers a joined vault; replaces the record of the same device and vault. */
export function savePeerVault(record: PeerVaultRecord): boolean {
  const rest = listPeerVaults().filter(
    (r) => !(r.deviceId === record.deviceId && r.vault === record.vault),
  );
  return write([...rest, record]);
}

export function forgetPeerVault(deviceId: string, vault: string): void {
  write(listPeerVaults().filter((r) => !(r.deviceId === deviceId && r.vault === vault)));
}

export function subscribePeerVaults(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
