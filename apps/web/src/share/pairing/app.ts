// The pairing flows wired to this app: its identity, its paired-devices store, the lazily loaded device crypto and
// the real relay socket.
import { needsReloadFor, connectLocked } from "../../net/connect-lock";
import { relayOrigin } from "../../net/relay/origins";
import { createRelayClient } from "../../net/relay/socket";
import { loadDeviceCrypto } from "../crypto/loader";
import { pairedDevices } from "../devices-store";
import { deviceIdentity } from "../identity";
import { relayTokens } from "../relay-tokens";
import { PairingError } from "./engine";
import { createRelayPairingTransport } from "./relay-channel";
import type { PairingDeps } from "./service";

/** True when this page may open a socket to the relay now (a relay added after start needs a reload first). */
export function relayAdmitted(url: string): boolean {
  const origin = relayOrigin(url);
  return origin !== null && !(connectLocked() && needsReloadFor(origin));
}

let shared: PairingDeps | null = null;

export function appPairingDeps(): PairingDeps {
  shared ??= {
    identity: deviceIdentity(),
    devices: pairedDevices(),
    crypto: loadDeviceCrypto,
    connect: async (url) => {
      if (!relayAdmitted(url)) throw new PairingError("relay-not-enabled");
      await relayTokens().load([url]);
      const authToken = relayTokens().get(url);
      return createRelayPairingTransport(
        createRelayClient({ url, clientName: "postapad-web", ...(authToken ? { authToken } : {}) }),
      );
    },
  };
  return shared;
}
