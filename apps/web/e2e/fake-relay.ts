// A relay in memory for end-to-end tests: speaks the relay protocol (docs/PROTOCOL.md) over Playwright's WebSocket
// routing, so browser contexts can pair, signal and forward frames through it with no server and no network. It keeps
// what the real relay keeps (nameplates, two-peer rooms, signals passed along unchanged, the optional binary forwarder)
// and never looks inside a signal body or a forwarder payload.
import { createHash } from "node:crypto";
import type { Page, WebSocketRoute } from "@playwright/test";

/** The relay address the pairing and session specs configure. */
export const RELAY_URL = "ws://localhost:8787/";

interface Conn {
  peer: number;
  ws: WebSocketRoute;
  rooms: Set<string>;
}

type Msg = Record<string, unknown> & { t: string; id?: string };

export interface FakeRelayOptions {
  /** Offer the binary forwarder (relay-forward links). Default false. */
  forward?: boolean;
  /** Answer every binary frame with this error (and carry nothing), like a relay whose forwarder quota is used up. */
  forwardError?: "quota-exceeded" | "forward-disabled";
  /** Token mode: `hello` must carry this token, else the relay answers auth-required / auth-failed and closes. */
  token?: string;
  /** ICE servers advertised in `welcome`. Default none. */
  ice?: { urls: string[]; username?: string; credential?: string }[];
}

export class FakeRelay {
  private nextPeer = 1;
  private nextPlate = 1;
  private counter = 0;
  private readonly plates = new Set<string>();
  private readonly rooms = new Map<string, Set<Conn>>();
  private readonly conns = new Map<number, Conn>();
  /** Every signal body that went through, for "the relay saw nothing readable" checks. */
  readonly signals: string[] = [];
  /** Binary forwarder frames the relay carried. */
  binaryFrames = 0;
  /** Number of sockets opened to this relay. */
  connections = 0;
  /** The address of every socket opened (a token must never appear in one). */
  readonly urls: string[] = [];
  /** The token each `hello` carried (undefined when none). */
  readonly helloTokens: (string | undefined)[] = [];

  constructor(private readonly o: FakeRelayOptions = {}) {}

  /** Routes the relay address of `page` (default {@link RELAY_URL}) to this relay. */
  async attach(page: Page, url?: string): Promise<void> {
    await page.routeWebSocket(url ?? /^ws:\/\/localhost:8787\//, (ws) => this.accept(ws));
  }

  /** Closes every socket, as a relay restart would. */
  dropAll(): void {
    for (const c of [...this.conns.values()]) void c.ws.close();
  }

  private ulid(): string {
    return "0" + String(++this.counter).padStart(25, "0");
  }

  private send(c: Conn, m: Record<string, unknown>): void {
    c.ws.send(JSON.stringify(m));
  }

  private accept(ws: WebSocketRoute): void {
    this.connections++;
    this.urls.push(ws.url());
    const c: Conn = { peer: this.nextPeer++, ws, rooms: new Set() };
    this.conns.set(c.peer, c);
    ws.onMessage((raw) => {
      if (typeof raw === "string") this.handle(c, JSON.parse(raw) as Msg);
      else this.binary(c, raw);
    });
    ws.onClose(() => {
      this.conns.delete(c.peer);
      for (const room of [...c.rooms]) this.leave(c, room);
    });
  }

  private others(room: string, c: Conn): Conn[] {
    return [...(this.rooms.get(room) ?? [])].filter((x) => x !== c);
  }

  private leave(c: Conn, room: string): void {
    c.rooms.delete(room);
    this.rooms.get(room)?.delete(c);
    for (const o of this.others(room, c))
      this.send(o, { t: "peer", room, peer: c.peer, state: "left" });
  }

  private handle(c: Conn, m: Msg): void {
    const re = m.id;
    const forward = this.o.forward === true;
    switch (m.t) {
      case "hello": {
        const given = (m.auth as { token?: string } | undefined)?.token;
        this.helloTokens.push(given);
        if (this.o.token !== undefined && given !== this.o.token) {
          this.send(c, { t: "error", code: given === undefined ? "auth-required" : "auth-failed" });
          void c.ws.close();
          return;
        }
        this.send(c, {
          t: "welcome",
          v: 1,
          session: `s${c.peer}`,
          peerId: c.peer,
          limits: {
            signalBody: 16384,
            forwardPayload: forward ? 65536 : 0,
            roomCapacity: 2,
            msgRate: 1000,
            msgBurst: 1000,
            idleSec: 300,
            resumeSec: 60,
          },
          ice: this.o.ice ?? [],
          forward,
          minClientV: 1,
        });
        return;
      }
      case "ping":
        this.send(c, { t: "pong", re });
        return;
      case "allocate": {
        const nameplate = String(this.nextPlate++);
        this.plates.add(nameplate);
        this.send(c, { t: "allocated", re, nameplate, ttlSec: 600 });
        return;
      }
      case "join": {
        const room = String(m.room);
        const plate = room.startsWith("nameplate:") ? room.slice("nameplate:".length) : null;
        if (plate !== null && !this.plates.has(plate)) {
          this.send(c, { t: "error", re, code: "unknown-room" });
          return;
        }
        const members = this.rooms.get(room) ?? new Set<Conn>();
        if (members.size >= 2 && !members.has(c)) {
          this.send(c, { t: "error", re, code: "room-full" });
          return;
        }
        const peers = [...members].filter((x) => x !== c).map((x) => x.peer);
        members.add(c);
        this.rooms.set(room, members);
        c.rooms.add(room);
        this.send(c, {
          t: "joined",
          re,
          room,
          peer: c.peer,
          peers,
          resume: Buffer.from(
            createHash("sha256").update(`${room}${c.peer}`).digest().subarray(0, 16),
          ).toString("base64url"),
        });
        for (const o of this.others(room, c))
          this.send(o, { t: "peer", room, peer: c.peer, state: "joined" });
        return;
      }
      case "signal": {
        const room = String(m.room);
        if (!c.rooms.has(room)) {
          this.send(c, { t: "error", re, code: "unknown-room" });
          return;
        }
        this.signals.push(String(m.body));
        this.send(c, { t: "ack", re });
        const to = typeof m.to === "number" ? m.to : undefined;
        for (const o of this.others(room, c)) {
          if (to !== undefined && o.peer !== to) continue;
          this.send(o, { t: "signal", id: this.ulid(), room, from: c.peer, body: m.body });
        }
        return;
      }
      case "close-nameplate":
        this.plates.delete(String(m.room).slice("nameplate:".length));
        this.send(c, { t: "ack", re });
        return;
      case "leave":
        this.leave(c, String(m.room));
        this.send(c, { t: "ack", re });
        return;
      default:
    }
  }

  // Forwarder frame: [1][room hash 16][peer u32 BE][payload]. The recipient field becomes the sender on the way out.
  private binary(c: Conn, buf: Buffer): void {
    if (this.o.forward !== true || buf.length < 22 || buf[0] !== 1) return;
    this.binaryFrames++;
    if (this.o.forwardError) {
      this.send(c, { t: "error", code: this.o.forwardError });
      return;
    }
    const to = this.conns.get(buf.readUInt32BE(17));
    if (!to) return;
    const hash = buf.subarray(1, 17);
    const shared = [...c.rooms].some(
      (r) =>
        to.rooms.has(r) && createHash("sha256").update(r).digest().subarray(0, 16).equals(hash),
    );
    if (!shared) return;
    const out = Buffer.from(buf);
    out.writeUInt32BE(c.peer, 17);
    to.ws.send(out);
  }
}
