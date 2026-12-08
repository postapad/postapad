import { webcrypto } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  MemoryTransferStore,
  type RelayClient,
  type RelayEvent,
  type RoomId,
  type SessionClock,
  type Welcome,
} from "@postapad/protocol";
import type { PairRecord } from "../devices-store";
import type { DeviceKeys } from "../identity";
import { testCrypto } from "../pairing/test-support";
import { ShareSessions } from "./manager";

class Clock implements SessionClock {
  t = Date.UTC(2026, 11, 8, 12);
  private timers: { at: number; fn: () => void }[] = [];
  now(): number {
    return this.t;
  }
  setTimer(fn: () => void, ms: number): () => void {
    const timer = { at: this.t + Math.max(0, ms), fn };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((x) => x !== timer);
    };
  }
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = due.at;
      due.fn();
    }
    this.t = end;
  }
}

const welcome: Welcome = {
  v: 1,
  session: "s",
  peerId: 1,
  limits: {
    signalBody: 16384,
    forwardPayload: 65536,
    roomCapacity: 2,
    msgRate: 10,
    msgBurst: 20,
    idleSec: 60,
    resumeSec: 60,
  },
  ice: [],
  forward: true,
  minClientV: 1,
};

/** A relay client that is connected at once and answers every join with a fresh seat and resume token. */
class FakeClient {
  currentState: "open" | "closed" = "open";
  welcome: Welcome | null = welcome;
  /** Every join: the room, the resume token it presented and the id it repeated. */
  joins: { room: RoomId; resume: string | undefined; joinId: string | undefined }[] = [];
  /** The latest token per room, and a rejoin per room that got no reply (as the real client keeps them). */
  readonly seats = new Map<RoomId, string>();
  readonly unanswered = new Map<RoomId, string>();
  private readonly ls = new Set<(e: RelayEvent) => void>();
  constructor(private readonly tokens: () => string) {}
  on(l: (e: RelayEvent) => void) {
    this.ls.add(l);
    return () => this.ls.delete(l);
  }
  started = false;
  start() {
    this.started = true;
  }
  close() {
    this.currentState = "closed";
  }
  join(room: RoomId, resume?: string, joinId?: string) {
    this.joins.push({ room, resume, joinId });
    const token = this.tokens();
    this.seats.set(room, token);
    return Promise.resolve({ t: "joined", re: "j", room, peer: 1, peers: [], resume: token });
  }
  seatClaim(room: RoomId) {
    const resume = this.seats.get(room);
    return resume === undefined ? null : { resume, joinId: this.unanswered.get(room) ?? null };
  }
  leave() {
    return Promise.resolve();
  }
  signal() {
    return Promise.resolve();
  }
  /** The client gives up reconnecting: it reports its rooms lost, then closes. */
  giveUp(rooms: RoomId[]) {
    this.currentState = "closed";
    for (const room of rooms) this.emit({ type: "room-lost", room, code: "disconnected" });
    this.seats.clear();
    this.unanswered.clear();
    this.emit({ type: "state", state: "closed", reason: "gave up reconnecting" });
  }
  private emit(e: RelayEvent) {
    for (const l of [...this.ls]) l(e);
  }
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => setTimeout(r, 0));
};

describe("share sessions and relay seats", () => {
  it("claims its seats back with their resume tokens after a relay client gave up reconnecting", async () => {
    const c = testCrypto();
    const mine = c.generatePrivateKey();
    const other = c.generatePrivateKey();
    const clock = new Clock();
    let n = 0;
    const clients: FakeClient[] = [];
    const pair: PairRecord = {
      deviceId: "dev",
      name: "Other",
      noisePublic: c.publicKey(other),
      agePublic: new Uint8Array(32),
      pairedAt: 0,
      via: "code",
      lastSeen: null,
    };
    const m = new ShareSessions({
      identity: {
        loadKeys: () =>
          Promise.resolve({
            noisePrivate: mine,
            noisePublic: c.publicKey(mine),
          } as unknown as DeviceKeys),
      },
      devices: {
        list: () => Promise.resolve([pair]),
        markSeen: () => Promise.resolve(),
        subscribe: () => () => undefined,
      },
      crypto: () => Promise.resolve(c),
      relays: () => ["ws://relay.test/"],
      connect: () => {
        const client = new FakeClient(() => `token-${String(++n)}`);
        clients.push(client);
        return client as unknown as RelayClient;
      },
      openDirect: () => Promise.reject(new Error("no direct links here")),
      openForward: () => Promise.reject(new Error("no forwarder here")),
      store: new MemoryTransferStore(),
      sha256: async (d) => new Uint8Array(await webcrypto.subtle.digest("SHA-256", d.slice())),
      clock,
      randomBytes: (k) => webcrypto.getRandomValues(new Uint8Array(k)),
      now: () => clock.now(),
      receiveAlways: () => true,
    });
    m.sync();
    await settle();
    expect(clients).toHaveLength(1);
    const first = clients[0]!;
    expect(first.joins.length).toBeGreaterThan(0);
    const rooms = first.joins.map((j) => j.room);
    expect(first.joins.every((j) => j.resume === undefined)).toBe(true);
    // The last rejoin of the first room got no reply: the relay may have rotated its token already.
    first.unanswered.set(rooms[0]!, "01M9BBJ14V30AA7JAZFED1TZTS");
    const claims = rooms.map((room) => [room, first.seats.get(room), first.unanswered.get(room)]);

    // The relay connection could not be brought back in a few tries: the client closes for good. The relay still
    // holds this device's seats for a while.
    first.giveUp(rooms);
    clock.advance(60_000);
    await settle();
    expect(clients).toHaveLength(2);
    const second = clients[1]!;
    // The new client asks for the same seats, not for new ones next to them.
    expect(second.joins.map((j) => [j.room, j.resume, j.joinId])).toEqual(claims);
    m.stop();
  });
});
