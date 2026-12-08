// The relay-backed pairing transport: a nameplate room on a relay, seen as the `PairingChannel` the engine needs.
// Everything sent here is already a PAKE message or ciphertext; the relay only passes the `signal` bodies along.
//
// This is also the seam for the live session layer: a paired-device session joins a daily `pair:` room the same way
// (join, signals, peer events), so the same shape of channel can carry its handshake.
import {
  decodeBase64,
  encodeBase64,
  type ErrorCode,
  type Off,
  type PeerId,
  type RelayClient,
  type RelayEvent,
  RelayRequestError,
  type RoomId,
} from "@postapad/protocol";
import type { PairingChannel } from "./engine";

export interface HostedNameplate {
  /** The public half of the short code (1-9999). */
  nameplate: string;
  /** How long the relay keeps it. */
  ttlSec: number;
  channel: PairingChannel;
  /** Tells the relay the code was used (or abandoned), so nobody else can join it. */
  closeNameplate(): Promise<void>;
}

/** What a pairing flow needs from the network. Tests and other carriers implement it too. */
export interface PairingTransport {
  /** Reserves a nameplate and joins its room (the device that shows the code). */
  host(): Promise<HostedNameplate>;
  /** Joins a nameplate's room (the device that typed or scanned the code). */
  join(nameplate: string): Promise<PairingChannel>;
  /** Closes the connection. */
  close(): void;
}

const roomOf = (nameplate: string): RoomId => `nameplate:${nameplate}`;

/**
 * A relay room seen as a pairing channel, plus what a paired-device session needs on top: who sent a signal, sending
 * to one peer, and which peers are in the room. Everything sent is already a PAKE message or ciphertext.
 */
export interface RoomChannel extends PairingChannel {
  readonly room: RoomId;
  /** Signals with the relay peer that sent them. */
  onSignal(listener: (bytes: Uint8Array, from: PeerId) => void): Off;
  /** Sends to one peer of the room. */
  sendTo(bytes: Uint8Array, peer: PeerId): Promise<void>;
  /** A peer arrived (true) or left for good (false). */
  onPeerChange(listener: (peer: PeerId, present: boolean) => void): Off;
  /** The other peers in the room now. */
  peers(): PeerId[];
  /** Stops listening to the client (the room itself is left by the caller). */
  dispose(): void;
}

/** A channel for one room of an open relay client. The client must already be started. */
export function relayRoomChannel(
  client: RelayClient,
  room: RoomId,
  initialPeers: readonly number[],
): RoomChannel {
  const peers = new Set<number>(initialPeers);
  const messageListeners = new Set<(b: Uint8Array) => void>();
  const signalListeners = new Set<(b: Uint8Array, from: PeerId) => void>();
  const peerListeners = new Set<(present: boolean) => void>();
  const peerChangeListeners = new Set<(peer: PeerId, present: boolean) => void>();
  const closeListeners = new Set<(reason: string) => void>();
  let disposed = false;
  const off: Off = client.on((e: RelayEvent) => {
    switch (e.type) {
      case "signal": {
        if (e.room !== room) return;
        const bytes = decodeBase64(e.body);
        if (!bytes) return;
        for (const l of [...messageListeners]) l(bytes);
        for (const l of [...signalListeners]) l(bytes, e.from);
        return;
      }
      case "peer": {
        if (e.peer.room !== room) return;
        const who = e.peer.peer;
        let present: boolean;
        if (e.peer.state === "left") {
          if (!peers.delete(who)) return;
          present = false;
        } else if (e.peer.state === "joined" || e.peer.state === "resumed") {
          if (peers.has(who)) return;
          peers.add(who);
          present = true;
        } else return; // "away": the seat is kept, so the device may come back
        for (const l of [...peerChangeListeners]) l(who, present);
        const any = peers.size > 0;
        for (const l of [...peerListeners]) l(any);
        return;
      }
      case "rejoined":
        if (e.joined.room !== room) return;
        {
          // The list is the truth after a reconnect: a peer that left while this connection was down never sent a
          // "left" event, so it is gone now and must not stay as a target for sessions.
          const now = new Set<number>(e.joined.peers);
          const gone = [...peers].filter((p) => !now.has(p));
          for (const p of gone) {
            peers.delete(p);
            for (const l of [...peerChangeListeners]) l(p, false);
          }
          for (const p of now) {
            if (peers.has(p)) continue;
            peers.add(p);
            for (const l of [...peerChangeListeners]) l(p, true);
          }
          if (gone.length > 0 || now.size > 0)
            for (const l of [...peerListeners]) l(peers.size > 0);
        }
        return;
      case "room-lost":
        if (e.room === room) for (const l of [...closeListeners]) l(e.code);
        return;
      case "state":
        if (e.state === "closed") for (const l of [...closeListeners]) l(e.reason ?? "closed");
        return;
      default:
    }
  });
  const add = <T>(set: Set<T>, l: T): Off => {
    set.add(l);
    return () => void set.delete(l);
  };
  return {
    room,
    send: (bytes) => client.signal(room, encodeBase64(bytes)),
    sendTo: (bytes, peer) => client.signal(room, encodeBase64(bytes), peer),
    onMessage: (l) => add(messageListeners, l),
    onSignal: (l) => add(signalListeners, l),
    onPeer: (l) => add(peerListeners, l),
    onPeerChange: (l) => add(peerChangeListeners, l),
    hasPeer: () => peers.size > 0,
    peers: () => [...peers],
    onClose: (l) => {
      const un = add(closeListeners, l);
      return () => {
        un();
        if (closeListeners.size === 0 && messageListeners.size === 0 && signalListeners.size === 0)
          off();
      };
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      off();
    },
  };
}

/** How many times a code that just turned out to be taken is replaced by a new one. */
const HOST_ATTEMPTS = 3;

/**
 * Pairing over a relay connection. `client` is started here and closed by `close()`.
 *
 * A relay that refuses the connection for good (it needs an access token, the token is wrong) answers with an error
 * and closes; the request that was waiting then only sees "closed". That reason is passed on here, so the caller can
 * say what is actually wrong.
 */
export function createRelayPairingTransport(client: RelayClient): PairingTransport {
  let fatal: ErrorCode | null = null;
  client.on((e) => {
    if (e.type === "error" && e.fatal) fatal = e.code;
  });
  const surface = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      if (
        fatal !== null &&
        e instanceof RelayRequestError &&
        (e.code === "closed" || e.code === "disconnected")
      )
        throw new RelayRequestError(fatal);
      throw e;
    }
  };
  client.start();
  return {
    host: () =>
      surface(async () => {
        for (let attempt = 1; ; attempt++) {
          const a = await client.allocate();
          const room = roomOf(a.nameplate);
          try {
            const joined = await client.join(room);
            return {
              nameplate: a.nameplate,
              ttlSec: a.ttlSec,
              channel: relayRoomChannel(client, room, joined.peers),
              closeNameplate: () => client.closeNameplate(room),
            };
          } catch (e) {
            // Somebody else already sat in the room of a number that was just handed out to us: take another.
            const taken = e instanceof RelayRequestError && e.code === "room-full";
            if (!taken || attempt >= HOST_ATTEMPTS) throw e;
          }
        }
      }),
    join: (nameplate) =>
      surface(async () => {
        const room = roomOf(nameplate);
        const joined = await client.join(room);
        return relayRoomChannel(client, room, joined.peers);
      }),
    close: () => client.close(),
  };
}
