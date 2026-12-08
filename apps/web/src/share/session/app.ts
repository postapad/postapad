// The live-session manager wired to this app: its identity and paired devices, the lazily loaded device crypto, the
// real relay sockets, WebRTC and forwarder links, and the transfer store in IndexedDB. Created on first use; the
// main window's Receive dialog starts it at start-up only when "Receive while the app is open" is on.
import type { TransferStore } from "@postapad/protocol";
import { expirePartials, storageFits } from "../receive/partials";
import { t } from "../../i18n";
import { openForwardLink } from "../../net/forward-link";
import { createRelayClient } from "../../net/relay/socket";
import { openRtcLink } from "../../net/rtc";
import { shellAllowsRelay } from "../../platform/shell-features";
import { getSettings } from "../../settings/store";
import { showToast } from "../../shell/toast";
import { loadDeviceCrypto } from "../crypto/loader";
import { pairedDevices } from "../devices-store";
import { deviceIdentity } from "../identity";
import { relayAdmitted } from "../pairing/app";
import { relayTokens } from "../relay-tokens";
import { hostConfirmed, relayList } from "../relays";
import { openTransferStore } from "../transfer-store";
import { ShareSessions } from "./manager";

const LISTEN_LOCK = "postapad:share-receive";

/** True when "Receive while the app is open" is on. */
export const receiveAlways = (): boolean => getSettings().share.receive;

/**
 * Relays a session may use now: enabled, allowed for this page, and agreed to (asked once per host, or implied by
 * "Receive while the app is open", which the user switched on knowing it connects).
 */
export function sessionRelays(): string[] {
  if (!shellAllowsRelay()) return [];
  return relayList()
    .filter(
      (r) =>
        r.enabled &&
        relayAdmitted(r.url) &&
        (receiveAlways() || relayHeld > 0 || hostConfirmed(r.url)),
    )
    .map((r) => r.url);
}

/** Open "reachable through the relay" holds: the user switched it on knowing it connects, like "Receive always". */
let relayHeld = 0;
/** Keeps the app in the rooms of its paired devices (and allows enabled relays) until the returned function runs. */
export function holdRelayListening(): () => void {
  relayHeld++;
  const release = shareSessions().holdListening();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    relayHeld = Math.max(0, relayHeld - 1);
    release();
  };
}

/** Browser tests can hold chunk writes after `n` stored chunks, to stop a transfer in the middle. */
let stallAfter: number | null = null;
let stored = 0;
export function stallTransfersAfter(n: number | null): void {
  stallAfter = n;
  stored = 0;
}
export const transfersStalled = (): boolean => stallAfter !== null && stored >= stallAfter;

function stallable(store: TransferStore): TransferStore {
  return {
    get: (tid) => store.get(tid),
    put: (r) => store.put(r),
    list: () => store.list(),
    delete: (tid) => store.delete(tid),
    putChunk: (tid, index, data) => {
      if (stallAfter !== null && stored >= stallAfter) return new Promise<void>(() => undefined);
      stored++;
      return store.putChunk(tid, index, data);
    },
    chunkIndexes: (tid) => store.chunkIndexes(tid),
    readChunks: (tid) => store.readChunks(tid),
  };
}

let releaseLock: (() => void) | null = null;

function acquireListenLock(): Promise<boolean> {
  // Older browsers have no Web Locks: one window is all they can coordinate, so it may listen.
  if (!("locks" in navigator)) return Promise.resolve(true);
  const locks = navigator.locks;
  return new Promise<boolean>((resolve) => {
    void locks
      .request(LISTEN_LOCK, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(false);
          return undefined;
        }
        resolve(true);
        return new Promise<void>((release) => {
          releaseLock = release;
        });
      })
      .catch(() => {
        resolve(true);
      });
  });
}

let transferStore: TransferStore | null = null;
/** This app's transfer store (IndexedDB `postapad-transfers`). */
export function appTransferStore(): TransferStore {
  transferStore ??= stallable(openTransferStore());
  return transferStore;
}

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data.slice()));
}

let shared: ShareSessions | null = null;

export function shareSessions(): ShareSessions {
  if (shared) return shared;
  const manager: ShareSessions = new ShareSessions(
    {
      identity: deviceIdentity(),
      devices: pairedDevices(),
      crypto: loadDeviceCrypto,
      relays: sessionRelays,
      prepare: (urls) => relayTokens().load(urls),
      connect: (url) => {
        const authToken = relayTokens().get(url);
        return createRelayClient({
          url,
          clientName: "postapad-web",
          ...(authToken ? { authToken } : {}),
          isTransferActive: () => {
            const s = manager.getState();
            return s.receiving.length > 0 || s.jobs.some((j) => j.status === "sending");
          },
        });
      },
      openDirect: (o) => openRtcLink(o),
      openForward: (o) => openForwardLink(o),
      store: appTransferStore(),
      canFit: (size) =>
        storageFits(size, "storage" in navigator ? () => navigator.storage.estimate() : undefined),
      sha256,
      clock: {
        now: () => Date.now(),
        setTimer: (fn, ms) => {
          const h = setTimeout(fn, ms);
          return () => clearTimeout(h);
        },
      },
      randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
      now: () => Date.now(),
      receiveAlways,
      acquireListenLock,
      releaseListenLock: () => {
        releaseLock?.();
        releaseLock = null;
      },
    },
    {
      received: (name, device) =>
        showToast(t("receive.toast.received", "Received {name} from {device}", { name, device })),
      receiveFailed: (device, code) =>
        showToast(
          code === "failed"
            ? t(
                "receive.toast.noSpace",
                "A transfer from {device} could not be stored, probably because storage is full. Free some space and ask for it again.",
                { device },
              )
            : t("receive.toast.failed", "A transfer from {device} stopped. Nothing was imported.", {
                device,
              }),
        ),
    },
  );
  shared = manager;
  // Abandoned unfinished transfers go after a bounded age (nothing is running yet at this point).
  expirePartials(appTransferStore(), Date.now()).catch(() => undefined);
  for (const fn of [...created]) fn(manager);
  created.clear();
  return manager;
}

/** The manager if something already created it (no side effects). */
export const existingShareSessions = (): ShareSessions | null => shared;

const created = new Set<(m: ShareSessions) => void>();
/** Calls `fn` with the manager now if it exists, else once it is created. Returns the cancel. */
export function whenShareSessions(fn: (m: ShareSessions) => void): () => void {
  if (shared) {
    fn(shared);
    return () => undefined;
  }
  created.add(fn);
  return () => void created.delete(fn);
}
