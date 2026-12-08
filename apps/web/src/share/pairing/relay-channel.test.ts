import { describe, expect, it } from "vitest";
import {
  encodeBase64,
  RelayRequestError,
  type RelayClient,
  type RelayEvent,
} from "@postapad/protocol";
import { createRelayPairingTransport, relayRoomChannel } from "./relay-channel";

function fakeClient() {
  const listeners = new Set<(e: RelayEvent) => void>();
  const sent: { room: string; body: string }[] = [];
  const client = {
    on: (l: (e: RelayEvent) => void) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    signal: async (room: string, body: string) => void sent.push({ room, body }),
  } as unknown as RelayClient;
  const emit = (e: RelayEvent): void => listeners.forEach((l) => l(e));
  return { client, emit, sent, listeners };
}

const room = "nameplate:5";

describe("relay room channel", () => {
  it("sends base64 signals and delivers only this room's signals as bytes", async () => {
    const f = fakeClient();
    const ch = relayRoomChannel(f.client, room, []);
    const got: number[][] = [];
    ch.onMessage((b) => got.push([...b]));
    await ch.send(Uint8Array.of(1, 2, 3));
    expect(f.sent).toEqual([{ room, body: encodeBase64(Uint8Array.of(1, 2, 3)) }]);
    f.emit({ type: "signal", id: "x", room, from: 2, body: encodeBase64(Uint8Array.of(9, 8)) });
    f.emit({
      type: "signal",
      id: "y",
      room: "nameplate:6",
      from: 2,
      body: encodeBase64(Uint8Array.of(7)),
    });
    f.emit({ type: "signal", id: "z", room, from: 2, body: "not base64!" });
    expect(got).toEqual([[9, 8]]);
  });

  it("tracks the other device from the join and from peer events", () => {
    const f = fakeClient();
    const ch = relayRoomChannel(f.client, room, []);
    const seen: boolean[] = [];
    ch.onPeer((p) => seen.push(p));
    expect(ch.hasPeer()).toBe(false);
    f.emit({ type: "peer", peer: { room, peer: 3, state: "joined" } });
    f.emit({ type: "peer", peer: { room, peer: 3, state: "away" } });
    expect(ch.hasPeer()).toBe(true);
    f.emit({ type: "peer", peer: { room, peer: 3, state: "left" } });
    f.emit({ type: "peer", peer: { room: "nameplate:6", peer: 4, state: "joined" } });
    expect(seen).toEqual([true, false]);
    expect(relayRoomChannel(f.client, room, [2]).hasPeer()).toBe(true);
  });

  it("drops a peer that is missing from the list of a rejoin (it left while the connection was down)", () => {
    const f = fakeClient();
    const ch = relayRoomChannel(f.client, room, [3]);
    const changes: [number, boolean][] = [];
    ch.onPeerChange((p, present) => changes.push([p, present]));
    f.emit({
      type: "rejoined",
      joined: { room, peer: 4, peers: [40], resume: "r" },
    } as unknown as RelayEvent);
    expect(changes).toEqual([
      [3, false],
      [40, true],
    ]);
    expect(ch.peers()).toEqual([40]);
  });

  it("reports a lost room and a closed client, and stops listening when released", () => {
    const f = fakeClient();
    const ch = relayRoomChannel(f.client, room, []);
    const reasons: string[] = [];
    const offClose = ch.onClose((r) => reasons.push(r));
    const offMsg = ch.onMessage(() => undefined);
    const offPeer = ch.onPeer(() => undefined);
    f.emit({ type: "room-lost", room, code: "disconnected" });
    f.emit({ type: "state", state: "closed", reason: "gone" });
    expect(reasons).toEqual(["disconnected", "gone"]);
    offMsg();
    offPeer();
    offClose();
    expect(f.listeners.size).toBe(0);
  });
});

/** A client whose allocate/join answers come from scripts. */
function scriptedClient(opts: {
  allocate: (() => Promise<{ nameplate: string; ttlSec: number }>)[];
  join: (() => Promise<{ peers: number[] }>)[];
}) {
  const f = fakeClient();
  const calls = { allocate: 0, join: 0, started: 0 };
  const client = {
    ...(f.client as unknown as Record<string, unknown>),
    start: () => {
      calls.started++;
    },
    close: () => undefined,
    closeNameplate: async () => undefined,
    allocate: () => opts.allocate[calls.allocate++]!(),
    join: () => opts.join[calls.join++]!(),
  } as unknown as RelayClient;
  return { client, emit: f.emit, calls };
}

describe("relay pairing transport", () => {
  it("takes another number when the one it was just given is already occupied", async () => {
    const f = scriptedClient({
      allocate: [
        async () => ({ nameplate: "11", ttlSec: 600 }),
        async () => ({ nameplate: "22", ttlSec: 600 }),
      ],
      join: [() => Promise.reject(new RelayRequestError("room-full")), async () => ({ peers: [] })],
    });
    const hosted = await createRelayPairingTransport(f.client).host();
    expect(hosted.nameplate).toBe("22");
    expect(f.calls).toMatchObject({ allocate: 2, join: 2 });
  });

  it("gives up after a few occupied numbers and reports the relay as full", async () => {
    const taken = () => Promise.reject(new RelayRequestError("room-full"));
    const f = scriptedClient({
      allocate: [1, 2, 3, 4].map((n) => async () => ({ nameplate: String(n), ttlSec: 600 })),
      join: [taken, taken, taken, taken],
    });
    await expect(createRelayPairingTransport(f.client).host()).rejects.toMatchObject({
      code: "room-full",
    });
    expect(f.calls.allocate).toBe(3);
  });

  it("does not retry other refusals, such as a rate limit", async () => {
    const f = scriptedClient({
      allocate: [() => Promise.reject(new RelayRequestError("rate-limited", 5000))],
      join: [],
    });
    await expect(createRelayPairingTransport(f.client).host()).rejects.toMatchObject({
      code: "rate-limited",
    });
    expect(f.calls.allocate).toBe(1);
  });

  it("reports why a relay closed the connection for good instead of a plain 'closed'", async () => {
    const f = scriptedClient({
      allocate: [
        async () => {
          f.emit({ type: "error", code: "auth-required", fatal: true });
          throw new RelayRequestError("closed");
        },
      ],
      join: [],
    });
    await expect(createRelayPairingTransport(f.client).host()).rejects.toMatchObject({
      code: "auth-required",
    });
  });

  it("leaves a plain disconnect as it is", async () => {
    const f = scriptedClient({
      allocate: [() => Promise.reject(new RelayRequestError("disconnected"))],
      join: [],
    });
    await expect(createRelayPairingTransport(f.client).host()).rejects.toMatchObject({
      code: "disconnected",
    });
  });
});
