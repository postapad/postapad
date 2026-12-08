// Opens the remote vault the tab chose (called by notes/backend.ts before it would open local storage) and keeps the
// status store current while its connection comes and goes. The connection retries on its own with a growing delay; this
// adds an immediate retry when the browser says it is online again.
import type { StorageBackend } from "@postapad/core";
import { peerMirrorScope, remoteMirrorScope, setMirrorScope } from "../storage/mirror-scope";
import { isPeerUrl, listPeerVaults, peerDeviceOf } from "../storage/peer-vaults";
import { openRemoteVault } from "../storage/remote-app";
import type { RemoteBackend } from "../storage/remote-backend";
import { listRemoteVaults } from "../storage/remote-vaults";
import { connectErrorId } from "./connect-flow";
import {
  readRemoteChoice,
  setRemoteStatus,
  setRetryHandler,
  writeRemoteChoice,
} from "./remote-status";

function follow(backend: RemoteBackend, url: string): void {
  const c = backend.connection;
  const sync = (): void =>
    setRemoteStatus({
      state: c.state,
      readOnly: backend.readOnly,
      role: backend.role,
    });
  setRemoteStatus({ active: true, url, vault: backend.vault, ended: null, startFailed: null });
  sync();
  c.onState(sync);
  c.onReady(sync);
  c.onEnd((code) => {
    setRemoteStatus({ ended: code, state: "closed" });
  });
  setRetryHandler(() => c.retryNow());
  globalThis.addEventListener("online", () => c.retryNow());
}

/**
 * The backend of the remote vault this tab chose, or null when it chose none or the vault could not be opened (then the
 * choice is dropped, the failure is in the status store and the page runs on its local notes).
 */
export async function openChosenRemote(): Promise<StorageBackend | null> {
  const choice = readRemoteChoice();
  if (!choice) return null;
  if (isPeerUrl(choice.url)) {
    // A vault on a paired home computer, reached through the relay.
    const peer = listPeerVaults().find(
      (r) => r.deviceId === peerDeviceOf(choice.url) && r.vault === choice.vault,
    );
    if (!peer) {
      writeRemoteChoice(null);
      return null;
    }
    try {
      // Unsaved text is recovered per vault: set before anything reads the mirror.
      setMirrorScope(peerMirrorScope(peer.deviceId, peer.vault));
      const backend = await (await import("../storage/peer-app")).openPeerVault(peer);
      follow(backend, choice.url);
      return backend;
    } catch (e) {
      setMirrorScope(null);
      writeRemoteChoice(null);
      setRemoteStatus({ startFailed: { vault: peer.vault, error: connectErrorId(e) } });
      return null;
    }
  }
  const record = listRemoteVaults().find((r) => r.url === choice.url && r.vault === choice.vault);
  if (!record) {
    writeRemoteChoice(null);
    return null;
  }
  try {
    setMirrorScope(remoteMirrorScope(record.url, record.vault));
    const backend = await openRemoteVault(record);
    follow(backend, record.url);
    return backend;
  } catch (e) {
    setMirrorScope(null);
    writeRemoteChoice(null);
    setRemoteStatus({ startFailed: { vault: record.vault, error: connectErrorId(e) } });
    return null;
  }
}
