// Wires the relay bridge into the desktop app: while remote access runs here AND "Also reachable through paired
// devices' relay" is on, this window stays in the relay rooms of the paired devices and carries their sessions to the
// embedded server (relay-bridge.ts). Off, or remote access stopped: the rooms are left and every bridged session ends.
// Nothing here runs in the browser or on shells without the peer calls.
import { shareSessions, holdRelayListening } from "../share/session/app";
import { getSettings, subscribeSettings } from "../settings/store";
import { remoteAccessApi } from "../settings/sections/RemoteAccess";
import { RelayBridge, type PeerHost } from "./relay-bridge";

let started = false;

export function startRelayBridge(): void {
  if (started) return;
  const api = remoteAccessApi();
  const peer = api?.peer?.bind(api);
  if (!api || !peer) return;
  started = true;
  const host: PeerHost = { peer: (call) => peer(call) };
  const clock = {
    now: () => Date.now(),
    setTimer: (fn: () => void, ms: number) => {
      const h = setTimeout(fn, ms);
      return () => {
        clearTimeout(h);
      };
    },
  };
  let running = false;
  let active: { release: () => void; off: () => void; bridge: RelayBridge } | null = null;

  const apply = (): void => {
    const want = running && getSettings().remoteAccess.viaRelay;
    if (want && !active) {
      const release = holdRelayListening();
      const bridge = new RelayBridge(host, clock);
      const off = shareSessions().onDeviceSession((_id, ds) => {
        bridge.attach(ds);
      });
      active = { release, off, bridge };
    } else if (!want && active) {
      const a = active;
      active = null;
      a.off();
      a.bridge.stopAll();
      a.release();
    }
  };

  api.onState((s) => {
    running = s.running;
    apply();
  });
  void api.state().then((s) => {
    running = s.running;
    apply();
  });
  subscribeSettings(apply);
}
