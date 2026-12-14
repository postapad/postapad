// L0 link over the relay's ciphertext forwarder (docs/PROTOCOL.md, binary frames; only when `welcome.forward`).
// A link talks to one peer of one room through an open RelayClient. The relay sees opaque bytes only: the frames are
// already end-to-end encrypted by the session layer above.
import {
  ForwardError,
  LINK_FRAME_MAX,
  decodeForwardFrame,
  encodeForwardFrame,
  roomHash,
  type Link,
  type Off,
  type PeerId,
  type RelayClient,
  type RoomId,
} from "@postapad/protocol";

export type ForwardLinkErrorKind = "disabled" | "not-connected" | "cancelled";

export class ForwardLinkError extends Error {
  constructor(readonly kind: ForwardLinkErrorKind) {
    super(`forward link: ${kind}`);
    this.name = "ForwardLinkError";
  }
}

export interface ForwardLinkOptions {
  client: RelayClient;
  room: RoomId;
  /** The other device's peer id in the room. */
  peer: PeerId;
  /** Aborted when the caller no longer wants the link (its session ended): the open stops waiting and fails. */
  signal?: AbortSignal;
}

/** The room of the last frame each relay client sent: a relay error carries no room, so it is blamed on that one. */
const lastSent = new WeakMap<RelayClient, RoomId>();

/** One live forward link per (client, room, peer): a newer link closes the older one, so no frames reach the old one. */
const live = new WeakMap<RelayClient, Map<string, () => void>>();

/**
 * Resolves once the client is connected. While it is (re)connecting this waits for the next connection; it rejects
 * with `not-connected` when the client is idle or has closed for good, and with `cancelled` as soon as `signal` is
 * aborted (its listener on the shared client is removed at once).
 */
function connected(client: RelayClient, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.reject(new ForwardLinkError("cancelled"));
  const state = client.currentState;
  if (state === "open") return Promise.resolve();
  if (state !== "connecting" && state !== "reconnecting")
    return Promise.reject(new ForwardLinkError("not-connected"));
  return new Promise<void>((resolve, reject) => {
    const settle = (error: ForwardLinkError | null): void => {
      off();
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onAbort = (): void => {
      settle(new ForwardLinkError("cancelled"));
    };
    const off = client.on((e) => {
      if (e.type !== "state") return;
      if (e.state === "open") settle(null);
      else if (e.state === "closed" || e.state === "idle")
        settle(new ForwardLinkError("not-connected"));
    });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Opens the forward link. While the relay connection is coming back after a cut, this waits for it: a cut is not a
 * missing path. Throws `ForwardLinkError` when the relay did not advertise the forwarder, the client is idle or
 * closed, or `o.signal` was aborted (a cancelled open never replaces the live link of the same peer). The link closes
 * when the relay connection ends for good, the peer leaves, or the room is lost.
 */
export async function openForwardLink(o: ForwardLinkOptions): Promise<Link> {
  await connected(o.client, o.signal);
  const welcome = o.client.welcome;
  if (o.client.currentState !== "open" || !welcome) throw new ForwardLinkError("not-connected");
  if (!welcome.forward) throw new ForwardLinkError("disabled");
  const hash = await roomHash(o.room);
  const cap = Math.min(LINK_FRAME_MAX, welcome.limits.forwardPayload);
  if (cap <= 0) throw new ForwardLinkError("disabled");
  // Checked after the last await: from here on nothing waits, so a cancelled open never reaches the live table.
  if (o.signal?.aborted) throw new ForwardLinkError("cancelled");

  const bytesListeners = new Set<(b: Uint8Array) => void>();
  const closeListeners = new Set<(r: string) => void>();
  let closed = false;
  const offs: Off[] = [];

  const key = `${o.room}\n${o.peer}`;
  let table = live.get(o.client);
  if (!table) live.set(o.client, (table = new Map<string, () => void>()));
  table.get(key)?.();

  const finish = (reason: string): void => {
    if (closed) return;
    closed = true;
    for (const off of offs) off();
    if (table.get(key) === finish2) table.delete(key);
    for (const l of [...closeListeners]) l(reason);
  };
  const finish2 = (): void => {
    finish("replaced");
  };
  table.set(key, finish2);

  offs.push(
    o.client.on((e) => {
      if (e.type === "binary") {
        let f;
        try {
          f = decodeForwardFrame(e.bytes);
        } catch (err) {
          if (err instanceof ForwardError) return;
          throw err;
        }
        if (f.peer !== o.peer || !sameBytes(f.roomHash, hash)) return;
        if (f.payload.length > LINK_FRAME_MAX) return;
        const payload = f.payload.slice();
        for (const l of [...bytesListeners]) l(payload);
      } else if (e.type === "error") {
        // The relay refused the forwarder (docs/PROTOCOL.md section 4): the link cannot work, so end it with the code.
        if (
          (e.code === "forward-disabled" || e.code === "quota-exceeded") &&
          lastSent.get(o.client) === o.room
        )
          finish(e.code);
      } else if (e.type === "state") {
        if (e.state === "closed") finish("relay closed");
      } else if (e.type === "peer") {
        if (e.peer.room === o.room && e.peer.peer === o.peer && e.peer.state === "left")
          finish("peer left");
      } else if (e.type === "room-lost") {
        if (e.room === o.room) finish("room lost");
      }
    }),
  );

  return {
    kind: "relay-forward",
    send(bytes) {
      if (bytes.length > LINK_FRAME_MAX) throw new RangeError("link frame over 16384 bytes");
      if (closed || bytes.length === 0 || bytes.length > cap) return;
      lastSent.set(o.client, o.room);
      // Dropped silently while the relay socket is down; the session resends.
      o.client.sendBinary(encodeForwardFrame({ roomHash: hash, peer: o.peer, payload: bytes }));
    },
    onBytes(l) {
      bytesListeners.add(l);
      return () => bytesListeners.delete(l);
    },
    onClose(l) {
      closeListeners.add(l);
      return () => closeListeners.delete(l);
    },
    close() {
      finish("closed");
    },
  };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
