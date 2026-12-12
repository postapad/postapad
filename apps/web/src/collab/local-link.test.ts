// The link between windows of one device that share a note: message checks, per-sender order and gaps over a fake
// BroadcastChannel, the window list from a lock snapshot, and a host with two local guests (convergence, host change).
import { describe, expect, it } from "vitest";
import { MemoryYDocStore, bodyOf, newNoteDoc, openNoteHub, type Identity } from "@postapad/sync";
import {
  LocalLink,
  helloAnswer,
  holderAfterLive,
  parseLocalMessage,
  windowsOfLocks,
  type LocalMessage,
  type PortLike,
} from "./local-link";
import { GuestReplica, HostSession, connectLocal, newPeerId } from "./session";

const ID = "01JF0000000000000000000002";
const FILE = `---\nid: ${ID}\n---\nhello\n`;
const ME: Identity = { deviceId: "dev", name: "This device" };

/** A BroadcastChannel stand-in: messages are queued (structured copy) and delivered by `flush()`, in order. */
class Bus {
  private readonly ports = new Set<FakePort>();
  private readonly queue: { from: FakePort; data: unknown }[] = [];
  drop = 0;
  port(): FakePort {
    const p = new FakePort(this);
    this.ports.add(p);
    return p;
  }
  post(from: FakePort, data: unknown): void {
    if (this.drop > 0) {
      this.drop--;
      return;
    }
    this.queue.push({ from, data: structuredClone(data) });
  }
  remove(p: FakePort): void {
    this.ports.delete(p);
  }
  flush(): void {
    for (let n = 0; this.queue.length > 0 && n < 100_000; n++) {
      const { from, data } = this.queue.shift()!;
      for (const p of this.ports) if (p !== from) p.onmessage?.({ data });
    }
  }
}
class FakePort implements PortLike {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  constructor(private readonly bus: Bus) {}
  postMessage(message: unknown): void {
    this.bus.post(this, message);
  }
  close(): void {
    this.bus.remove(this);
  }
}

/** Delivers everything queued, letting promise work in between run (no timers: the order is the bus order). */
const settle = async (bus: Bus): Promise<void> => {
  for (let i = 0; i < 50; i++) {
    bus.flush();
    for (let j = 0; j < 10; j++) await Promise.resolve();
  }
  bus.flush();
};

describe("local link messages", () => {
  it("drops foreign and malformed messages", () => {
    expect(parseLocalMessage({ t: "hello", from: "a" })).toBeNull();
    expect(parseLocalMessage({ ns: "other", t: "hello", from: "a" })).toBeNull();
    expect(parseLocalMessage({ ns: "postapad", t: "frame", from: "a", to: "b" })).toBeNull();
    expect(parseLocalMessage({ ns: "postapad", t: "host", from: "a", epoch: 2 })).toEqual({
      t: "host",
      from: "a",
      epoch: 2,
    });
    expect(parseLocalMessage({ ns: "postapad", t: "solo", from: "a" })).toEqual({
      t: "solo",
      from: "a",
    });
  });

  it("delivers messages for this window or for all, never its own", () => {
    const bus = new Bus();
    const got: LocalMessage[] = [];
    const a = new LocalLink(bus.port(), "A", { message: () => undefined, gap: () => undefined });
    new LocalLink(bus.port(), "B", { message: (m) => got.push(m), gap: () => undefined });
    a.post({ t: "hello" });
    a.post({ t: "show", to: "C" });
    a.post({ t: "show", to: "B" });
    bus.flush();
    expect(got.map((m) => m.t)).toEqual(["hello", "show"]);
  });

  it("frames arrive in order; a missed frame is reported as a gap", () => {
    const bus = new Bus();
    const frames: number[] = [];
    const gaps: string[] = [];
    const a = new LocalLink(bus.port(), "A", { message: () => undefined, gap: () => undefined });
    new LocalLink(bus.port(), "B", {
      message: (m) => {
        if (m.t === "frame") frames.push(m.bytes[0]!);
      },
      gap: (from) => gaps.push(from),
    });
    const to = a.linkTo("B");
    to.send("sync", new Uint8Array([1]));
    to.send("sync", new Uint8Array([2]));
    bus.drop = 1;
    to.send("sync", new Uint8Array([3]));
    to.send("sync", new Uint8Array([4]));
    to.send("sync", new Uint8Array([5]));
    bus.flush();
    expect(frames).toEqual([1, 2, 5]);
    expect(gaps).toEqual(["A"]);
  });
});

describe("window list from locks", () => {
  it("lists each other window once, with its kind", () => {
    const p = "postapad:note-view-X:";
    expect(
      windowsOfLocks(
        [
          `${p}main:w1`,
          `${p}note:w2`,
          `${p}note:w2`,
          `${p}note:me`,
          `${p}odd:w3`,
          "postapad:note-X",
          undefined,
        ],
        p,
        "me",
      ),
    ).toEqual([
      { id: "w1", kind: "main" },
      { id: "w2", kind: "note" },
    ]);
  });
});

/** A host window and guest windows over one bus, wired as local-share.ts wires them. */
async function setup(store: MemoryYDocStore, file: string, hostWindow: string) {
  const written: string[] = [];
  const hub = await openNoteHub({
    store,
    hubId: "vault",
    noteId: ID,
    file,
    newLineageId: () => "01JF00000000000000000000L1",
    hub: { host: ME },
  });
  const host = new HostSession({
    hub,
    hubId: "vault",
    store,
    write: (text) => {
      written.push(text);
      return Promise.resolve({ ok: true });
    },
    conflict: () => {
      throw new Error("no conflict expected");
    },
  });
  return { host, written, hostWindow };
}

function wireHost(bus: Bus, host: HostSession, self: string) {
  const peers = new Map<string, number>();
  const link: LocalLink = new LocalLink(bus.port(), self, {
    message: (m) => {
      if (m.t === "hello") {
        const peer = newPeerId();
        peers.set(m.from, peer);
        host.connect(peer, ME, "editor", link.linkTo(m.from), true);
        link.post({ t: "host", epoch: 1 });
      } else if (m.t === "frame") {
        const peer = peers.get(m.from);
        if (peer !== undefined) host.receive(peer, m.channel, m.bytes);
      }
    },
    gap: () => undefined,
  });
  return link;
}

async function guestWindow(bus: Bus, self: string, client: number) {
  const replica = await GuestReplica.open({
    noteId: ID,
    hub: "vault",
    store: null,
    events: { conflict: () => undefined },
    newDoc: () => newNoteDoc(client),
  });
  const box: { hostWindow: string | null } = { hostWindow: null };
  const link: LocalLink = new LocalLink(bus.port(), self, {
    message: (m) => {
      if (m.t === "host") {
        box.hostWindow = m.from;
        replica.detachLink();
        replica.attach(link.linkTo(m.from));
      } else if (m.t === "frame" && m.from === box.hostWindow) replica.handle(m.channel, m.bytes);
    },
    gap: () => undefined,
  });
  link.post({ t: "hello" });
  return { replica, link, box };
}

const text = (r: GuestReplica): string => r.text();
const type = (r: GuestReplica, at: number, s: string): void => {
  const body = bodyOf(r.ydoc);
  body.insert(Math.min(at, body.length), s);
};

describe("a host window and two guest windows", () => {
  it(
    "random edits in every window converge in all replicas and in the file",
    { timeout: 30_000 },
    async () => {
      const bus = new Bus();
      const store = new MemoryYDocStore();
      const { host, written } = await setup(store, FILE, "H");
      const own = await GuestReplica.open({
        noteId: ID,
        hub: "vault",
        store: null,
        events: { conflict: () => undefined },
        newDoc: () => newNoteDoc(11),
      });
      connectLocal(host, own, ME, "owner");
      wireHost(bus, host, "H");
      const a = await guestWindow(bus, "A", 21);
      const b = await guestWindow(bus, "B", 31);
      await settle(bus);
      expect(text(a.replica)).toBe(FILE);
      let seed = 7;
      const rnd = (n: number): number => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed % n;
      };
      const all = [own, a.replica, b.replica];
      for (let i = 0; i < 200; i++) {
        const r = all[rnd(3)]!;
        type(r, rnd(40), String.fromCharCode(97 + rnd(26)));
        if (i % 17 === 0) await settle(bus);
      }
      await settle(bus);
      await host.settle();
      expect(text(a.replica)).toBe(text(own));
      expect(text(b.replica)).toBe(text(own));
      expect(written.at(-1)).toBe(text(own));
    },
  );

  it(
    "when the host window goes, a guest hosts from the stored state and nothing typed is lost",
    { timeout: 30_000 },
    async () => {
      const bus = new Bus();
      const store = new MemoryYDocStore();
      const first = await setup(store, FILE, "H");
      const own = await GuestReplica.open({
        noteId: ID,
        hub: "vault",
        store: null,
        events: { conflict: () => undefined },
        newDoc: () => newNoteDoc(12),
      });
      connectLocal(first.host, own, ME, "owner");
      const hostLink = wireHost(bus, first.host, "H");
      const a = await guestWindow(bus, "A", 22);
      const b = await guestWindow(bus, "B", 32);
      await settle(bus);
      type(own, 0, "H1 ");
      type(a.replica, 0, "A1 ");
      await settle(bus);
      await first.host.stop();
      hostLink.close();
      const file = first.written.at(-1)!;
      // Typed while there is no host: kept in the replicas.
      type(a.replica, 0, "A2 ");
      type(b.replica, 0, "B2 ");
      // A takes the lock: its replica becomes the new host's own; B joins it.
      const second = await setup(store, file, "A");
      a.link.close();
      a.replica.detachLink();
      connectLocal(second.host, a.replica, ME, "owner");
      wireHost(bus, second.host, "A");
      b.link.post({ t: "hello" });
      await settle(bus);
      await second.host.settle();
      const final = text(a.replica);
      expect(text(b.replica)).toBe(final);
      for (const part of ["H1 ", "A1 ", "A2 ", "B2 "]) expect(final).toContain(part);
      expect(second.written.at(-1)).toBe(final);
    },
  );
});

describe("the holder's answers", () => {
  const none = { holds: false, hosting: false, guest: false, live: false };

  it("a hello is answered by the holder: host, or solo while a live share runs there", () => {
    expect(helloAnswer(none)).toBeNull();
    expect(helloAnswer({ ...none, holds: true })).toBe("host");
    expect(helloAnswer({ ...none, holds: true, live: true })).toBe("solo"); // a live share's hub is the only one
    // Its own hub (live too) or a guest that got the lock answers as host.
    expect(helloAnswer({ ...none, holds: true, hosting: true, live: true })).toBe("host");
    expect(helloAnswer({ ...none, hosting: true, live: true })).toBe("host");
    expect(helloAnswer({ ...none, holds: true, guest: true, live: true })).toBe("host");
  });

  it("the live share ended: a window that said solo says holder, so waiting windows join it", () => {
    const after = { ...none, holds: true, saidSolo: true };
    expect(holderAfterLive(after)).toBe(true);
    expect(holderAfterLive({ ...after, live: true })).toBe(false); // still shared live
    expect(holderAfterLive({ ...after, saidSolo: false })).toBe(false); // nobody was told solo
    expect(holderAfterLive({ ...after, holds: false })).toBe(false); // the lock moved: the others see that themselves
    expect(holderAfterLive({ ...after, hosting: true })).toBe(false); // hosting already announced itself
    expect(holderAfterLive({ ...after, guest: true })).toBe(false);
  });
});
