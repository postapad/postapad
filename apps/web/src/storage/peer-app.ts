// The app side of vaults on paired home computers (no UI): the live-session manager and clock for `peer-backend.ts`, the
// saved records, and the pairing record check. The "Connect to vault" screen calls `joinPairedHome`; a tab that chose
// one of the vaults opens it with `openPeerVault`.
import { shareSessions } from "../share/session/app";
import { pairedDevices } from "../share/devices-store";
import { RemoteServerError, type RemoteBackend } from "./remote-backend";
import { joinPairedHome, openPeerBackend, type PeerDeps } from "./peer-backend";
import { savePeerVault, type PeerVaultRecord } from "./peer-vaults";

function deps(): PeerDeps {
  return {
    sessions: shareSessions(),
    clock: {
      now: () => Date.now(),
      setTimer: (fn, ms) => {
        const h = setTimeout(fn, ms);
        return () => {
          clearTimeout(h);
        };
      },
    },
  };
}

/** The paired device must still be paired: the relay rooms and the session key come from its record. */
async function pairedName(deviceId: string): Promise<string> {
  const pair = await pairedDevices().get(deviceId);
  if (!pair) throw new RemoteServerError("unknown-device", "that device is not paired any more");
  return pair.name;
}

/**
 * Finds (and, with an invite `code`, joins) the vaults of a paired home computer and remembers them. Pairing alone
 * grants nothing: without a code only vaults this device already belongs to are found.
 */
export async function joinHome(o: {
  deviceId: string;
  name: string;
  code?: string;
}): Promise<PeerVaultRecord[]> {
  const deviceName = await pairedName(o.deviceId);
  const vaults = await joinPairedHome(deps(), o.deviceId, {
    name: o.name,
    ...(o.code !== undefined ? { code: o.code } : {}),
  });
  const now = Date.now();
  const records = Object.entries(vaults).map(([vault, role]) => ({
    deviceId: o.deviceId,
    deviceName,
    vault,
    role,
    addedAt: now,
  }));
  for (const r of records) savePeerVault(r);
  return records;
}

/** Opens a joined vault on a paired home computer. Rejects with `RemoteServerError`. */
export async function openPeerVault(record: PeerVaultRecord): Promise<RemoteBackend> {
  await pairedName(record.deviceId);
  return openPeerBackend(deps(), record.deviceId, record.vault);
}
