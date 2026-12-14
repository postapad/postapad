import { describe, expect, it } from "vitest";
import {
  decodeForwardFrame,
  encodeForwardFrame,
  roomHash,
  type Link,
  type RelayClient,
  type RelayEvent,
  type Welcome,
} from "@postapad/protocol";
import { ForwardLinkError, openForwardLink } from "./forward-link";

const ROOM = `pair:${"A".repeat(43)}`;
const welcome = (forward: boolean, forwardPayload = 65536): Welcome => ({
  v: 1,
  session: "s",
  peerId: 1,
  limits: {
    signalBody: 16384,
    forwardPayload,
    roomCapacity: 2,
    msgRate: 10,
    msgBurst: 20,
    idleSec: 60,
    resumeSec: 60,
  },
  ice: [],
  forward,
  minClientV: 1,
});

class FakeClient {
  currentState: "open" | "reconnecting" | "closed" = "open";
  welcome: Welcome | null;
  sent: Uint8Array[] = [];
  private ls = new Set<(e: RelayEvent) => void>();
  constructor(w: Welcome | null) {
    this.welcome = w;
  }
  on(l: (e: RelayEvent) => void) {
    this.ls.add(l);
    return () => this.ls.delete(l);
  }
  sendBinary(b: Uint8Array) {
    this.sent.push(b);
    return true;
  }
  emit(e: RelayEvent) {
    for (const l of [...this.ls]) l(e);
  }
  get listeners() {
    return this.ls.size;
  }
}
const asClient = (c: FakeClient) => c as unknown as RelayClient;

describe("forward link", () => {
  it("refuses when the relay does not advertise the forwarder", async () => {
    const c = new FakeClient(welcome(false));
    await expect(openForwardLink({ client: asClient(c), room: ROOM, peer: 7 })).rejects.toThrow(
      ForwardLinkError,
    );
  });

  it("refuses when not connected", async () => {
    const c = new FakeClient(null);
    await expect(
      openForwardLink({ client: asClient(c), room: ROOM, peer: 7 }),
    ).rejects.toMatchObject({
      kind: "not-connected",
    });
  });

  it("waits out a cut of the relay connection, then opens", async () => {
    const c = new FakeClient(welcome(true));
    c.currentState = "reconnecting";
    let link: Link | null = null;
    const opening = openForwardLink({ client: asClient(c), room: ROOM, peer: 7 }).then((l) => {
      link = l;
    });
    await Promise.resolve();
    expect(link).toBeNull();
    c.currentState = "open";
    c.emit({ type: "state", state: "open" });
    await opening;
    expect(link).not.toBeNull();
    link!.send(new Uint8Array([1, 2]));
    expect(c.sent).toHaveLength(1);
  });

  it("refuses when the relay connection closes for good while it waits", async () => {
    const c = new FakeClient(welcome(true));
    c.currentState = "reconnecting";
    const opening = openForwardLink({ client: asClient(c), room: ROOM, peer: 7 });
    c.currentState = "closed";
    c.emit({ type: "state", state: "closed" });
    await expect(opening).rejects.toMatchObject({ kind: "not-connected" });
    expect(c.listeners).toBe(0);
  });

  it.each(["forward-disabled", "quota-exceeded"] as const)(
    "closes the link of the room the relay refused with its %s error, and no other room's",
    async (code) => {
      const c = new FakeClient(welcome(true));
      const link = await openForwardLink({ client: asClient(c), room: ROOM, peer: 7 });
      const other = await openForwardLink({
        client: asClient(c),
        room: "other-room",
        peer: 8,
      });
      const reasons: string[] = [];
      const otherReasons: string[] = [];
      link.onClose((r) => reasons.push(r));
      other.onClose((r) => otherReasons.push(r));
      link.send(new Uint8Array([1]));
      c.emit({ type: "error", code: "rate-limited", fatal: false });
      expect(reasons).toEqual([]);
      c.emit({ type: "error", code, fatal: false });
      expect(reasons).toEqual([code]);
      expect(otherReasons).toEqual([]);
    },
  );

  it("stops waiting as soon as its session ends, leaving no listener on the shared client", async () => {
    const c = new FakeClient(welcome(true));
    c.currentState = "reconnecting";
    const end = new AbortController();
    const opening = openForwardLink({
      client: asClient(c),
      room: ROOM,
      peer: 7,
      signal: end.signal,
    });
    expect(c.listeners).toBe(1);
    end.abort();
    await expect(opening).rejects.toMatchObject({ kind: "cancelled" });
    expect(c.listeners).toBe(0);
    await expect(
      openForwardLink({ client: asClient(c), room: ROOM, peer: 7, signal: end.signal }),
    ).rejects.toMatchObject({ kind: "cancelled" });
    expect(c.listeners).toBe(0);
  });

  it("a cancelled open never replaces a newer session's link", async () => {
    const c = new FakeClient(welcome(true));
    // An ended session's open waits out a cut; a newer session's open gets the link first.
    c.currentState = "reconnecting";
    const end = new AbortController();
    const stale = openForwardLink({ client: asClient(c), room: ROOM, peer: 7, signal: end.signal });
    const staleError = stale.then(
      () => null,
      (e: unknown) => e,
    );
    end.abort();
    c.currentState = "open";
    const fresh = await openForwardLink({ client: asClient(c), room: ROOM, peer: 7 });
    const closed: string[] = [];
    fresh.onClose((r) => closed.push(r));
    c.emit({ type: "state", state: "open" });
    expect(await staleError).toMatchObject({ kind: "cancelled" });
    // Cancelled after the wait, while it was still opening: it stops before it touches the live link.
    const late = new AbortController();
    const opening = openForwardLink({
      client: asClient(c),
      room: ROOM,
      peer: 7,
      signal: late.signal,
    });
    late.abort();
    await expect(opening).rejects.toMatchObject({ kind: "cancelled" });
    expect(closed).toEqual([]);
    fresh.send(new Uint8Array([1]));
    expect(c.sent).toHaveLength(1);
  });

  it("sends frames addressed to the peer and delivers only that peer's frames of that room", async () => {
    const c = new FakeClient(welcome(true));
    const link = await openForwardLink({ client: asClient(c), room: ROOM, peer: 7 });
    expect(link.kind).toBe("relay-forward");
    const got: number[][] = [];
    link.onBytes((b) => got.push([...b]));

    link.send(new Uint8Array([1, 2, 3]));
    const f = decodeForwardFrame(c.sent[0]!);
    expect(f.peer).toBe(7);
    expect([...f.payload]).toEqual([1, 2, 3]);
    expect([...f.roomHash]).toEqual([...(await roomHash(ROOM))]);

    const hash = await roomHash(ROOM);
    const frame = (peer: number, h = hash) =>
      encodeForwardFrame({ roomHash: h, peer, payload: new Uint8Array([9, 9]) });
    c.emit({ type: "binary", bytes: frame(7) });
    c.emit({ type: "binary", bytes: frame(8) }); // other peer
    c.emit({ type: "binary", bytes: frame(7, await roomHash(`pair:${"B".repeat(43)}`)) }); // other room
    c.emit({ type: "binary", bytes: new Uint8Array([2, 0, 0]) }); // junk
    expect(got).toEqual([[9, 9]]);
  });

  it("carries a full 16384-byte frame and refuses a larger one", async () => {
    const c = new FakeClient(welcome(true));
    const link = await openForwardLink({ client: asClient(c), room: ROOM, peer: 7 });
    link.send(new Uint8Array(16384));
    expect(decodeForwardFrame(c.sent[0]!).payload.length).toBe(16384);
    expect(() => link.send(new Uint8Array(16385))).toThrow(RangeError);
    const hash = await roomHash(ROOM);
    const got: number[] = [];
    link.onBytes((b) => got.push(b.length));
    // The relay allows 64 KiB; the link contract does not.
    c.emit({
      type: "binary",
      bytes: encodeForwardFrame({ roomHash: hash, peer: 7, payload: new Uint8Array(16385) }),
    });
    c.emit({
      type: "binary",
      bytes: encodeForwardFrame({ roomHash: hash, peer: 7, payload: new Uint8Array(16384) }),
    });
    expect(got).toEqual([16384]);
  });

  it("honours a smaller forwarder limit from the relay", async () => {
    const c = new FakeClient(welcome(true, 1000));
    const link = await openForwardLink({ client: asClient(c), room: ROOM, peer: 7 });
    link.send(new Uint8Array(1001));
    expect(c.sent).toHaveLength(0);
    link.send(new Uint8Array(1000));
    expect(c.sent).toHaveLength(1);
  });

  it("closes when the relay closes, the peer leaves or the room is lost, once", async () => {
    for (const ev of [
      { type: "state", state: "closed" },
      { type: "peer", peer: { room: ROOM, peer: 7, state: "left" } },
      { type: "room-lost", room: ROOM, code: "disconnected" },
    ] as RelayEvent[]) {
      const c = new FakeClient(welcome(true));
      const link = await openForwardLink({ client: asClient(c), room: ROOM, peer: 7 });
      const reasons: string[] = [];
      link.onClose((r) => reasons.push(r));
      c.emit({ type: "peer", peer: { room: ROOM, peer: 8, state: "left" } }); // someone else
      expect(reasons).toEqual([]);
      c.emit(ev);
      c.emit(ev);
      expect(reasons).toHaveLength(1);
      expect(c.listeners).toBe(0);
      link.send(new Uint8Array([1]));
      expect(c.sent).toHaveLength(0);
    }
  });

  it("a newer link for the same peer replaces the older one", async () => {
    const c = new FakeClient(welcome(true));
    const a = await openForwardLink({ client: asClient(c), room: ROOM, peer: 7 });
    const closed: string[] = [];
    a.onClose((r) => closed.push(r));
    const b = await openForwardLink({ client: asClient(c), room: ROOM, peer: 7 });
    expect(closed).toEqual(["replaced"]);
    const got: number[] = [];
    b.onBytes((x) => got.push(x.length));
    const hash = await roomHash(ROOM);
    c.emit({
      type: "binary",
      bytes: encodeForwardFrame({ roomHash: hash, peer: 7, payload: new Uint8Array(3) }),
    });
    expect(got).toEqual([3]);
  });
});
