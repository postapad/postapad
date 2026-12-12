// The live note runtime over in-memory links: parts framing, host and guests co-editing, refusals kept as copies,
// lineage changes merged, resume after a drop, composition safety and the device-session demux.
import * as Y from "yjs";
import { Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import { describe, expect, it } from "vitest";
import {
  MemoryYDocStore,
  NoteHub,
  ORIGIN,
  bodyOf,
  decodeFrame,
  encodeFrame,
  newNoteDoc,
  materialize,
  openNoteHub,
  type Identity,
  type StoredDoc,
  type YDocStore,
  type PolicyMessage,
  type Role,
} from "@postapad/sync";
import { GuestStore } from "./guest-store";
import {
  CollabEndpoint,
  FRAME_MAX,
  GuestReplica,
  HOST_HUB_LIMITS,
  HOST_RATE_WINDOW_MS,
  HostSession,
  RATE_RETRY_MS,
  PART_MAX,
  PartJoiner,
  Pump,
  carryText,
  carryTyped,
  connectLocal,
  withCarriedState,
  decodeAwarenessFrame,
  decodePolicy,
  encodeAwarenessFrame,
  encodePolicy,
  sessionLink,
  splitParts,
  type ChannelLike,
  type CollabChannel,
  type CollabLink,
  type GuestState,
  type ReplicaSink,
  type ReplicaView,
} from "./session";

const ID = "01JF0000000000000000000001";
const INFO = { noteId: ID, lineage: "01JF00000000000000000000A1", epoch: 1 };
const FILE = `---\nid: ${ID}\ntitle: T\n---\nline1\nline2\nline3\n`;
const HOST: Identity = { deviceId: "host", name: "Host" };
const GUEST: Identity = { deviceId: "guest", name: "Guest" };
const OTHER: Identity = { deviceId: "other", name: "Other" };

const append = (doc: Y.Doc, text: string): void => {
  const body = bodyOf(doc);
  body.insert(body.length, text);
};

/** A view whose queue holds everything while a composition is active, like the editor binding. */
class FakeView implements ReplicaView {
  doc: Y.Doc | null = null;
  composing = false;
  binds = 0;
  private readonly queue: (() => void)[] = [];

  bind(doc: Y.Doc): ReplicaSink {
    this.doc = doc;
    this.binds++;
    const run = (fn: () => void): void => {
      if (this.composing) this.queue.push(fn);
      else fn();
    };
    return {
      receive: (u) => {
        run(() => {
          Y.applyUpdate(doc, u, ORIGIN.remote);
        });
      },
      defer: run,
    };
  }

  endComposition(): void {
    this.composing = false;
    for (const fn of this.queue.splice(0)) fn();
  }
}

interface Rig {
  host: HostSession;
  store: YDocStore;
  written: string[];
  hostConflicts: string[];
  owner: GuestReplica;
  ownerPolicy: PolicyMessage[];
  join(
    identity: Identity,
    o?: {
      role?: Role;
      peer?: number;
      store?: GuestStore | null;
      client?: number;
      schedule?: (fn: () => void, ms: number) => () => void;
      /** Connect as a guest the hub limits (default: trusted, like the host's own editor). */
      untrusted?: boolean;
    },
  ): Promise<Guest>;
}

interface Guest {
  replica: GuestReplica;
  conflicts: { text: string; reason: string }[];
  policy: PolicyMessage[];
  states: GuestState[];
  /** Drops the link (the replica keeps its changes). */
  drop(): void;
  /** A new link to the same host. */
  reconnect(): void;
}

async function rig(
  o: {
    file?: string;
    lineage?: string;
    write?: (text: string) => Promise<{ ok: true } | { ok: false; file: string }>;
    conflict?: (text: string) => unknown;
    refused?: () => void;
    /** The host's limits and rate-window clock (default: unlimited). */
    limits?: typeof HOST_HUB_LIMITS;
    now?: () => number;
    store?: YDocStore;
  } = {},
): Promise<Rig> {
  const file = o.file ?? FILE;
  const info = o.lineage ? { ...INFO, lineage: o.lineage, epoch: 2 } : INFO;
  const hub = NoteHub.open(file, info, {
    host: HOST,
    clientId: 1,
    ...(o.limits ? { limits: o.limits } : {}),
  });
  const written: string[] = [];
  const hostConflicts: string[] = [];
  const store = o.store ?? new MemoryYDocStore();
  const host = new HostSession({
    hub,
    hubId: "vault-h",
    store,
    write:
      o.write ??
      ((text) => {
        written.push(text);
        return Promise.resolve({ ok: true });
      }),
    conflict: o.conflict ?? ((text) => hostConflicts.push(text)),
    ...(o.refused ? { refused: o.refused } : {}),
    ...(o.now ? { now: o.now } : {}),
  });
  const ownerPolicy: PolicyMessage[] = [];
  const owner = await GuestReplica.open({
    noteId: ID,
    hub: "vault-h",
    store: null,
    events: {
      policy: (m) => ownerPolicy.push(m),
      conflict: (text) => hostConflicts.push(text),
    },
    newDoc: () => newNoteDoc(10),
  });
  connectLocal(host, owner, HOST, "owner", 0);
  let nextClient = 20;
  let nextPeer = 100;
  return {
    host,
    store,
    written,
    hostConflicts,
    owner,
    ownerPolicy,
    join: async (identity, j = {}) => {
      const conflicts: { text: string; reason: string }[] = [];
      const policy: PolicyMessage[] = [];
      const states: GuestState[] = [];
      const client = j.client ?? nextClient++;
      let made = 0;
      const peer = j.peer ?? nextPeer++;
      const replica = await GuestReplica.open({
        noteId: ID,
        hub: "vault-h",
        store: j.store ?? null,
        events: {
          policy: (m) => policy.push(m),
          conflict: (text, reason) => conflicts.push({ text, reason }),
          state: (s) => states.push(s),
        },
        // A fresh client id for every replica the guest makes (a carried-over replica starts a new one).
        newDoc: () => newNoteDoc(client * 100 + made++),
        ...(j.schedule ? { schedule: j.schedule } : {}),
      });
      const trusted = !j.untrusted;
      let off = connectLocal(host, replica, identity, j.role ?? "editor", peer, trusted);
      return {
        replica,
        conflicts,
        policy,
        states,
        drop: () => {
          off();
        },
        reconnect: () => {
          off = connectLocal(host, replica, identity, j.role ?? "editor", peer, trusted);
        },
      };
    },
  };
}

describe("parts framing", () => {
  it("an empty frame is one final part", () => {
    expect(splitParts(new Uint8Array(0))).toEqual([new Uint8Array([0])]);
  });

  it("splits at PART_MAX and joins back", () => {
    const frame = new Uint8Array(PART_MAX * 2 + 17).map((_, i) => i % 251);
    const parts = splitParts(frame);
    expect(parts.map((p) => p[0])).toEqual([1, 1, 0]);
    expect(parts.map((p) => p.length)).toEqual([PART_MAX + 1, PART_MAX + 1, 18]);
    const j = new PartJoiner();
    expect(j.push(parts[0]!)).toBeNull();
    expect(j.push(parts[1]!)).toBeNull();
    expect(j.push(parts[2]!)).toEqual(frame);
  });

  it("a frame of exactly PART_MAX bytes is one part", () => {
    const parts = splitParts(new Uint8Array(PART_MAX).fill(7));
    expect(parts).toHaveLength(1);
    expect(parts[0]![0]).toBe(0);
  });

  it("a bad part drops what was collected; the next frame still arrives", () => {
    const j = new PartJoiner();
    expect(j.push(new Uint8Array([1, 9, 9]))).toBeNull();
    expect(j.push(new Uint8Array([2, 1]))).toBeNull();
    expect(j.push(new Uint8Array([0, 5]))).toEqual(new Uint8Array([5]));
    expect(j.push(new Uint8Array(0))).toBeNull();
    expect(j.push(new Uint8Array([0, 6]))).toEqual(new Uint8Array([6]));
  });

  it("a frame over FRAME_MAX is dropped", () => {
    const j = new PartJoiner();
    const part = new Uint8Array(PART_MAX + 1).fill(1);
    let out: Uint8Array | null = null;
    for (let sent = 0; sent <= FRAME_MAX; sent += PART_MAX) out = j.push(part) ?? out;
    expect(out).toBeNull();
    expect(j.push(new Uint8Array([0, 3]))).toEqual(new Uint8Array([3]));
  });

  it("sessionLink sends parts on the named channel and delivers whole frames", async () => {
    const listeners = new Map<CollabChannel, (m: Uint8Array) => void>();
    const sent: [CollabChannel, Uint8Array][] = [];
    const open = (name: CollabChannel): ChannelLike => ({
      send: (m) => {
        sent.push([name, m]);
        return Promise.resolve();
      },
      onMessage: (l) => {
        listeners.set(name, l);
        return () => listeners.delete(name);
      },
    });
    const got: [CollabChannel, Uint8Array][] = [];
    const s = sessionLink(open, (ch, f) => got.push([ch, f]));
    expect([...listeners.keys()].sort()).toEqual(["awareness", "policy", "sync"]);
    const frame = new Uint8Array(PART_MAX + 5).fill(3);
    s.link.send("sync", frame);
    await Promise.resolve();
    expect(sent.map(([ch]) => ch)).toEqual(["sync", "sync"]);
    for (const [ch, m] of sent) listeners.get(ch)!(m);
    expect(got).toEqual([["sync", frame]]);
    s.close();
    expect(listeners.size).toBe(0);
  });
});

describe("awareness and policy frames", () => {
  it("round-trips a note id of any length", () => {
    for (const noteId of ["", ID, "노트".repeat(40)]) {
      const update = new Uint8Array([1, 2, 3]);
      expect(decodeAwarenessFrame(encodeAwarenessFrame(noteId, update))).toEqual({
        noteId,
        update,
      });
    }
  });

  it("rejects a truncated frame", () => {
    const f = encodeAwarenessFrame(ID, new Uint8Array([1]));
    expect(decodeAwarenessFrame(f.subarray(0, 5))).toBeNull();
    expect(decodeAwarenessFrame(new Uint8Array(0))).toBeNull();
  });

  it("policy messages round-trip; junk decodes to null", () => {
    const m: PolicyMessage = { t: "takeover-withdrawn", noteId: ID, requestId: "r1" };
    expect(decodePolicy(encodePolicy(m))).toEqual(m);
    expect(decodePolicy(new TextEncoder().encode("{"))).toBeNull();
  });
});

describe("Pump", () => {
  it("runs work queued from inside work after it, in order", () => {
    const p = new Pump();
    const log: string[] = [];
    p.run(() => {
      log.push("a");
      p.run(() => log.push("c"));
      log.push("b");
    });
    expect(log).toEqual(["a", "b", "c"]);
  });
});

describe("host and guests", () => {
  it("a guest joins and both sides edit the same note", async () => {
    const r = await rig();
    const g = await r.join(GUEST);
    expect(g.replica.text()).toBe(FILE);
    expect(g.replica.isLive()).toBe(true);
    expect(g.states.at(-1)).toBe("live");

    append(g.replica.ydoc, "from guest\n");
    expect(r.owner.text()).toBe(`${FILE}from guest\n`);
    append(r.owner.ydoc, "from host\n");
    expect(g.replica.text()).toBe(`${FILE}from guest\nfrom host\n`);

    await r.host.settle();
    expect(r.written.at(-1)).toBe(`${FILE}from guest\nfrom host\n`);
  });

  it("Korean text typed on both sides converges", async () => {
    const r = await rig();
    const g = await r.join(GUEST);
    const h = await r.join(OTHER);
    append(g.replica.ydoc, "안녕하세요\n");
    append(h.replica.ydoc, "반갑습니다\n");
    expect(g.replica.text()).toBe(h.replica.text());
    expect(r.owner.text()).toBe(g.replica.text());
    expect(r.owner.text()).toContain("안녕하세요\n");
    expect(r.owner.text()).toContain("반갑습니다\n");
  });

  it("remote changes wait for the composition to end", async () => {
    const r = await rig();
    const g = await r.join(GUEST);
    const view = new FakeView();
    g.replica.setView(view);
    expect(view.doc).toBe(g.replica.ydoc);

    view.composing = true;
    append(r.owner.ydoc, "while composing\n");
    expect(g.replica.text()).toBe(FILE);
    view.endComposition();
    expect(g.replica.text()).toBe(`${FILE}while composing\n`);
  });

  it("a guest over the host's rate keeps its replica and catches up after a pause", async () => {
    let clock = 0;
    const r = await rig({ limits: HOST_HUB_LIMITS, now: () => clock });
    const timers: { fn: () => void; ms: number }[] = [];
    const g = await r.join(GUEST, {
      untrusted: true,
      schedule: (fn, ms) => {
        timers.push({ fn, ms });
        return () => undefined;
      },
    });
    const binds = g.replica.ydoc;
    // Far more separate updates than one window allows, all at the same instant.
    for (let i = 0; i < HOST_HUB_LIMITS.maxUpdatesPerWindow + 50; i++) append(g.replica.ydoc, "x");
    const typed = g.replica.text();
    expect(r.owner.text()).not.toBe(typed);
    expect(g.conflicts).toEqual([]);
    expect(g.replica.ydoc).toBe(binds);
    expect(timers.map((t) => t.ms)).toEqual([RATE_RETRY_MS]);

    clock += HOST_RATE_WINDOW_MS;
    timers.shift()!.fn();
    expect(r.owner.text()).toBe(typed);
    expect(g.replica.text()).toBe(typed);
    expect(g.conflicts).toEqual([]);
    expect(g.replica.isLive()).toBe(true);
  });

  it("typing with an IME and presence at a steady pace never trips the host's rate window", async () => {
    let clock = 0;
    const r = await rig({ limits: HOST_HUB_LIMITS, now: () => clock });
    const g = await r.join(GUEST, { untrusted: true });
    const presence = new Awareness(g.replica.ydoc);
    // 15 syllables a second for 20 seconds: two composition updates and one presence frame each.
    for (let i = 0; i < 300; i++) {
      clock += 1000 / 15;
      append(g.replica.ydoc, "ㅎ");
      const body = bodyOf(g.replica.ydoc);
      body.delete(body.length - 1, 1);
      body.insert(body.length, "한");
      presence.setLocalState({ cursor: i, typing: true });
      g.replica.sendAwareness(encodeAwarenessUpdate(presence, [presence.clientID]));
    }
    presence.destroy();
    expect(g.conflicts).toEqual([]);
    expect(r.owner.text()).toBe(`${FILE}${"한".repeat(300)}`);
  });

  it("a refused edit is kept for a Conflict copy and the guest joins again", async () => {
    const r = await rig();
    const g = await r.join(GUEST);
    g.replica.holdOutgoing(true);
    append(g.replica.ydoc, "typed before the block\n");
    r.owner.sendPolicy({ t: "block", noteId: ID, blocked: true });
    expect(g.policy.some((m) => m.t === "state" && m.access === "read")).toBe(true);

    g.replica.holdOutgoing(false);
    expect(g.conflicts).toEqual([
      { text: `${FILE}typed before the block\n`, reason: "policy-blocked" },
    ]);
    expect(g.replica.text()).toBe(FILE);
    expect(r.owner.text()).toBe(FILE);
    expect(g.replica.isLive()).toBe(true);
  });

  it("the swap after a refusal waits for the composition, then rebinds the view", async () => {
    const r = await rig();
    const g = await r.join(GUEST);
    const view = new FakeView();
    g.replica.setView(view);
    const first = g.replica.ydoc;
    g.replica.holdOutgoing(true);
    append(first, "mine\n");
    r.owner.sendPolicy({ t: "block", noteId: ID, blocked: true });
    view.composing = true;
    g.replica.holdOutgoing(false);
    expect(view.doc).toBe(first);
    expect(g.conflicts).toEqual([]);
    view.endComposition();
    expect(view.doc).toBe(g.replica.ydoc);
    expect(view.doc).not.toBe(first);
    expect(view.binds).toBe(2);
    expect(g.conflicts.map((c) => c.text)).toEqual([`${FILE}mine\n`]);
  });

  it("a refusal that loses no text leaves no copy", async () => {
    const r = await rig();
    const g = await r.join(GUEST);
    g.replica.holdOutgoing(true);
    append(g.replica.ydoc, "x");
    const body = bodyOf(g.replica.ydoc);
    body.delete(body.length - 1, 1);
    r.owner.sendPolicy({ t: "block", noteId: ID, blocked: true });
    g.replica.holdOutgoing(false);
    expect(g.conflicts).toEqual([]);
    expect(g.replica.text()).toBe(FILE);
    expect(g.replica.isLive()).toBe(true);
  });

  it("changes made while the link was down go out when it resumes", async () => {
    const r = await rig();
    const g = await r.join(GUEST);
    g.drop();
    expect(g.states.at(-1)).toBe("offline");
    append(g.replica.ydoc, "offline\n");
    append(r.owner.ydoc, "online\n");
    expect(g.replica.text()).not.toContain("online");
    g.reconnect();
    expect(g.replica.text()).toBe(r.owner.text());
    expect(r.owner.text()).toContain("offline\n");
    expect(r.owner.text()).toContain("online\n");
  });

  it("resume() joins again on the same link and catches up", async () => {
    const r = await rig();
    const g = await r.join(GUEST);
    g.replica.resume();
    expect(g.replica.isLive()).toBe(true);
    append(r.owner.ydoc, "after resume\n");
    expect(g.replica.text()).toBe(r.owner.text());
  });

  it("an external change is rebased into every replica", async () => {
    const r = await rig();
    const g = await r.join(GUEST);
    const changed = FILE.replace("line1", "LINE1");
    expect(r.host.externalChange(changed, () => "unused")).toBe("rebased");
    expect(g.replica.text()).toBe(changed);
    expect(r.owner.text()).toBe(changed);
    expect(r.host.externalChange(changed, () => "unused")).toBe("unchanged");
  });

  it("an external change while a write is in flight asks to settle first", async () => {
    const r = await rig();
    append(r.owner.ydoc, "unwritten\n");
    expect(r.host.externalChange(FILE, () => "unused")).toBe("flush-first");
    await r.host.settle();
    expect(r.written.at(-1)).toBe(`${FILE}unwritten\n`);
  });

  it("offline changes are merged onto the lineage of a restarted host", async () => {
    const r = await rig();
    const g = await r.join(GUEST);
    g.drop();
    append(g.replica.ydoc, "offline line\n");
    const changed = FILE.replace("line1", "LINE1");
    const r2 = await rig({ file: changed, lineage: "01JF00000000000000000000A2" });
    connectLocal(r2.host, g.replica, GUEST, "editor", 300);
    expect(g.conflicts).toEqual([]);
    expect(r2.owner.text()).toBe(`${changed}offline line\n`);
    expect(g.replica.text()).toBe(r2.owner.text());
  });

  it("overlapping offline changes on an ended lineage are kept as a copy", async () => {
    const r = await rig();
    const g = await r.join(GUEST);
    g.drop();
    const body = bodyOf(g.replica.ydoc);
    const at = body.toJSON().indexOf("line2");
    body.delete(at, 5);
    body.insert(at, "guest2");
    const local = g.replica.text();
    const external = FILE.replace("line2", "external2");
    const r2 = await rig({ file: external, lineage: "01JF00000000000000000000A3" });
    connectLocal(r2.host, g.replica, GUEST, "editor", 300);
    expect(g.conflicts).toEqual([{ text: local, reason: "overlap" }]);
    expect(g.replica.text()).toBe(external);
    expect(r2.owner.text()).toBe(external);
  });

  it("a guest that missed nothing on an ended lineage just takes the new one", async () => {
    const r = await rig();
    const g = await r.join(GUEST);
    g.drop();
    const changed = FILE.replace("line3", "LINE3");
    const r2 = await rig({ file: changed, lineage: "01JF00000000000000000000A4" });
    connectLocal(r2.host, g.replica, GUEST, "editor", 300);
    expect(g.conflicts).toEqual([]);
    expect(g.replica.text()).toBe(changed);
  });

  it("a write that fails is written again on settle", async () => {
    const written: string[] = [];
    let fail = true;
    const r = await rig({
      write: (text) => {
        if (fail) {
          fail = false;
          return Promise.reject(new Error("disk full"));
        }
        written.push(text);
        return Promise.resolve({ ok: true });
      },
    });
    append(r.owner.ydoc, "x\n");
    await r.host.settle();
    await r.host.settle();
    expect(written.at(-1)).toBe(`${FILE}x\n`);
  });

  it("a write that meets a newer file merges it", async () => {
    let file = FILE;
    let conflictOnce = true;
    const r = await rig({
      write: (text) => {
        if (conflictOnce) {
          conflictOnce = false;
          file = FILE.replace("line1", "external1");
          return Promise.resolve({ ok: false, file });
        }
        file = text;
        return Promise.resolve({ ok: true });
      },
    });
    append(r.owner.ydoc, "hosted\n");
    await r.host.settle();
    await r.host.settle();
    expect(file).toContain("external1");
    expect(file).toContain("hosted\n");
    expect(r.owner.text()).toBe(file);
  });

  it("when the other text cannot be kept as a copy, nothing is written over it", async () => {
    const external = FILE.replace("line1", "external1");
    const writes: string[] = [];
    let refused = 0;
    const r = await rig({
      write: (text) => {
        writes.push(text);
        return Promise.resolve({ ok: false, file: external });
      },
      conflict: () => Promise.resolve(false),
      refused: () => refused++,
    });
    bodyOf(r.owner.ydoc).insert(0, "L"); // the same line the outside edit changed
    await r.host.settle();
    await r.host.settle();
    expect(writes).toHaveLength(1);
    expect(refused).toBe(1);
    // The saved state remembers the text that was on disk before, and that it is ahead of the file.
    const rec = await r.store.get("vault-h", ID);
    expect(rec?.dirty).toBe(true);
    expect(rec?.base).toBe(FILE);
  });

  it("the disk text and the unwritten flag follow each write into the saved state", async () => {
    const r = await rig();
    append(r.owner.ydoc, "typed\n");
    await r.host.settle();
    const rec = await r.store.get("vault-h", ID);
    expect(rec?.dirty).toBe(false);
    expect(rec?.base).toBe(`${FILE}typed\n`);
  });

  it("stop disconnects everyone and writes what is pending", async () => {
    const r = await rig();
    const g = await r.join(GUEST);
    append(g.replica.ydoc, "last words\n");
    await r.host.stop();
    expect(r.written.at(-1)).toBe(`${FILE}last words\n`);
    expect(r.host.isConnected(0)).toBe(false);
  });
});

describe("a window that takes over hosting", () => {
  /** A store that stops taking writes once its page is gone (what was put before stays). */
  class DyingStore extends MemoryYDocStore {
    dead = false;
    override put(record: StoredDoc): Promise<void> {
      return this.dead ? Promise.resolve() : super.put(record);
    }
  }

  /**
   * The hosting window writes, its page ends before the state after that write is persisted, and it typed more that
   * only a guest window received. The guest then opens the hub from the stored state, the file and its replica.
   */
  async function hostEndsAfterItsWrite() {
    const store = new DyingStore();
    let disk = FILE;
    const r = await rig({
      store,
      write: (text) => {
        disk = text;
        store.dead = text.endsWith("ab\n"); // the page ends right after this write landed
        return Promise.resolve({ ok: true });
      },
    });
    const g = await r.join(GUEST);
    append(r.owner.ydoc, "a\n");
    await r.host.settle();
    append(r.owner.ydoc, "ab\n");
    await r.host.settle();
    append(r.owner.ydoc, "abc\n"); // reaches the guest; never persisted, never written
    expect(store.dead).toBe(true);
    expect(disk).toBe(`${FILE}a\nab\n`);
    expect(g.replica.text()).toBe(`${FILE}a\nab\nabc\n`);
    return { store: store as YDocStore, disk, replica: g.replica };
  }

  it("the stored state names the write in flight; the new hub writes the rest, with no Conflict copy", async () => {
    const { store, disk, replica } = await hostEndsAfterItsWrite();
    const stored = await store.get("vault-h", ID);
    expect(stored?.base).toBe(`${FILE}a\n`); // the persist after the last write never happened
    expect(stored?.writing).toBe(disk);
    const copies: string[] = [];
    const hub = await openNoteHub({
      store: withCarriedState(store, Y.encodeStateAsUpdate(replica.ydoc)),
      hubId: "vault-h",
      noteId: ID,
      file: disk,
      newLineageId: () => "01JF00000000000000000000B2",
      hub: { host: GUEST, clientId: 7 },
      keepCopy: (text) => {
        copies.push(text);
        return Promise.resolve(true);
      },
    });
    expect(copies).toEqual([]);
    expect(hub.lineage.lineage).toBe(INFO.lineage);
    expect(hub.text()).toBe(`${FILE}a\nab\nabc\n`); // the text only the guest had is the hub's own
    expect(hub.unwritten()).toBe(true); // and is written
  });

  it("without the carried state the hub still resumes from its own write, and the carried text goes in as an edit", async () => {
    const { store, disk, replica } = await hostEndsAfterItsWrite();
    const copies: string[] = [];
    const hub = await openNoteHub({
      store,
      hubId: "vault-h",
      noteId: ID,
      file: disk,
      newLineageId: () => "01JF00000000000000000000B2",
      hub: { host: GUEST, clientId: 7 },
      keepCopy: (text) => {
        copies.push(text);
        return Promise.resolve(true);
      },
    });
    expect(copies).toEqual([]);
    const written: string[] = [];
    const host = new HostSession({
      hub,
      hubId: "vault-h",
      store: null,
      write: (text) => {
        written.push(text);
        return Promise.resolve({ ok: true });
      },
      conflict: (text) => copies.push(text),
    });
    const own = await GuestReplica.open({
      noteId: ID,
      hub: "vault-h",
      store: null,
      events: { conflict: (text) => copies.push(text) },
      newDoc: () => newNoteDoc(30),
    });
    connectLocal(host, own, GUEST, "owner", 0);
    expect(own.isLive()).toBe(true);
    // Typed on top of what the hub opened with (here: the file the old host wrote).
    expect(carryText(own.ydoc, `${FILE}a\nab\n`, replica.text())).toBe(true);
    await host.settle();
    expect(written.at(-1)).toBe(`${FILE}a\nab\nabc\n`);
    expect(copies).toEqual([]);
  });

  it("a replica of another lineage is not merged into the stored state", async () => {
    const { store } = await hostEndsAfterItsWrite();
    const other = NoteHub.open(
      FILE,
      { ...INFO, lineage: "01JF00000000000000000000C3" },
      { host: HOST },
    );
    const seen = await withCarriedState(store, other.encodeState()).get("vault-h", ID);
    expect(seen).toEqual(await store.get("vault-h", ID));
  });

  it("a guest that takes over while joining afresh carries the text its editor shows, merged with newer outside changes", async () => {
    const r = await rig();
    // A guest whose messages to the host can be held back (it is joining when the host goes away).
    let paused = false;
    const replica = await GuestReplica.open({
      noteId: ID,
      hub: "vault-h",
      store: null,
      events: { conflict: () => undefined },
      newDoc: () => newNoteDoc(50),
    });
    r.host.connect(
      200,
      GUEST,
      "editor",
      { send: (channel, frame) => replica.handle(channel, frame.slice()) },
      true,
    );
    replica.attach({
      send: (channel, frame) => {
        if (!paused) r.host.receive(200, channel, frame.slice());
      },
    });
    expect(replica.isLive()).toBe(true);
    paused = true;
    append(replica.ydoc, "mine\n");
    // The note's frontmatter changes so that the lineage ends: the guest starts joining afresh, on an empty doc.
    const restarted = FILE.replace("title: T", "title: [");
    expect(r.host.externalChange(restarted, () => "01JF00000000000000000000A9")).toBe(
      "new-lineage",
    );
    expect(replica.text()).toBe(""); // what the guest must never carry
    const shown = replica.shown();
    expect(materialize(shown.doc)).toBe(`${FILE}mine\n`);
    expect(shown.base).toBe(FILE);
    // The host goes away; the file changed outside once more. The guest's new hub: another lineage, no merged state.
    const file = restarted.replace("line1", "LINE1");
    const hub = await openNoteHub({
      store: withCarriedState(r.store, Y.encodeStateAsUpdate(shown.doc)),
      hubId: "vault-h",
      noteId: ID,
      file,
      newLineageId: () => "01JF00000000000000000000B3",
      hub: { host: GUEST, clientId: 51 },
    });
    expect(hub.lineage.lineage).not.toBe(INFO.lineage);
    const written: string[] = [];
    const host = new HostSession({
      hub,
      hubId: "vault-h",
      store: null,
      write: (text) => {
        written.push(text);
        return Promise.resolve({ ok: true });
      },
      conflict: () => undefined,
    });
    const own = await GuestReplica.open({
      noteId: ID,
      hub: "vault-h",
      store: null,
      events: { conflict: () => undefined },
      newDoc: () => newNoteDoc(52),
    });
    connectLocal(host, own, GUEST, "owner", 0);
    expect(carryText(own.ydoc, shown.base, materialize(shown.doc))).toBe(true);
    await host.settle();
    expect(written.at(-1)).toBe(`${file}mine\n`); // the outside changes stay, the typed line is added
  });

  it("typing after the snapshot is merged onto the hub's text; an overlap is reported, not applied", () => {
    const doc = newNoteDoc(40);
    const hub = NoteHub.open(FILE, INFO, { host: HOST, clientId: 41 });
    Y.applyUpdate(doc, hub.encodeState());
    bodyOf(doc).insert(0, "from the hub\n");
    expect(carryText(doc, FILE, `${FILE}typed\n`)).toBe(true);
    expect(bodyOf(doc).toJSON()).toBe("from the hub\nline1\nline2\nline3\ntyped\n");
    const before = bodyOf(doc).toJSON();
    // Typed where the hub's line went in: an overlap.
    expect(carryText(doc, FILE, FILE.replace("line1\n", "from me\nline1\n"))).toBe(false);
    expect(bodyOf(doc).toJSON()).toBe(before);
  });
});

describe("what the host's editor typed while sharing started", () => {
  /** The hub opened with the file as it is now: an outside change the editor has not reloaded is in it. */
  const hubDoc = (file: string) => {
    const doc = newNoteDoc(60);
    Y.applyUpdate(doc, NoteHub.open(file, INFO, { host: HOST, clientId: 61 }).encodeState());
    return doc;
  };
  const outside = FILE.replace("line2\n", "line2 changed outside\n");

  it("an outside change the editor has not reloaded is kept when nothing was typed", () => {
    const doc = hubDoc(outside);
    // The editor still shows what the binding loaded; that is the base, not the file just read.
    expect(carryTyped(doc, FILE, FILE)).toBeNull();
    expect(materialize(doc)).toBe(outside);
  });

  it("typed text goes in on top of the outside change", () => {
    const doc = hubDoc(outside);
    expect(carryTyped(doc, FILE, `${FILE}typed\n`)).toBeNull();
    expect(materialize(doc)).toBe(`${outside}typed\n`);
  });

  it("taking the file just read as the base would undo the outside change (the race this avoids)", () => {
    const doc = hubDoc(outside);
    expect(carryTyped(doc, outside, FILE)).toBeNull();
    expect(materialize(doc)).toBe(FILE);
  });

  it("typing over the line changed outside is an overlap: not applied, returned for a Conflict copy", () => {
    const doc = hubDoc(outside);
    const mine = FILE.replace("line2\n", "line2 mine\n");
    expect(carryTyped(doc, FILE, mine)).toBe(mine);
    expect(materialize(doc)).toBe(outside);
  });
});

describe("policy over the runtime", () => {
  it("set-mode and block from a non-owner are answered with errors naming the note", async () => {
    const r = await rig();
    const g = await r.join(GUEST);
    g.replica.sendPolicy({ t: "set-mode", mode: "view" });
    g.replica.sendPolicy({ t: "block", noteId: ID, blocked: true });
    g.replica.sendPolicy({ t: "block", noteId: "other-note", blocked: true });
    expect(g.policy.filter((m) => m.t === "error")).toEqual([
      { t: "error", noteId: null, request: "set-mode", reason: "not-owner" },
      { t: "error", noteId: ID, request: "block", reason: "not-owner" },
      { t: "error", noteId: "other-note", request: "block", reason: "unknown-note" },
    ]);
  });

  it("the owner's mode change reaches every guest", async () => {
    const r = await rig();
    const g = await r.join(GUEST);
    r.owner.sendPolicy({ t: "set-mode", mode: "view" });
    expect(g.policy.filter((m) => m.t === "state").at(-1)).toMatchObject({
      mode: "view",
      access: "read",
    });
  });

  it("an exclusive handover: ask, withdraw, ask again, accept", async () => {
    const r = await rig();
    r.owner.sendPolicy({ t: "set-mode", mode: "exclusive" });
    const g = await r.join(GUEST);
    g.replica.sendPolicy({ t: "takeover-request", noteId: ID, requestId: "g1" });
    expect(r.ownerPolicy.at(-1)).toMatchObject({ t: "takeover-ask", requestId: "g1" });
    g.replica.sendPolicy({ t: "takeover-cancel", noteId: ID, requestId: "g1" });
    expect(r.ownerPolicy.at(-1)).toEqual({ t: "takeover-withdrawn", noteId: ID, requestId: "g1" });

    g.replica.sendPolicy({ t: "takeover-request", noteId: ID, requestId: "g2" });
    r.owner.sendPolicy({ t: "takeover-answer", noteId: ID, requestId: "g2", accept: true });
    expect(g.policy).toContainEqual({
      t: "takeover-result",
      noteId: ID,
      requestId: "g2",
      granted: true,
    });
    expect(g.policy.filter((m) => m.t === "state").at(-1)).toMatchObject({
      access: "edit",
      editor: GUEST.deviceId,
    });
    append(g.replica.ydoc, "now mine\n");
    expect(r.owner.text()).toContain("now mine\n");
  });

  it("the asked editor hears when the requester leaves", async () => {
    const r = await rig();
    r.owner.sendPolicy({ t: "set-mode", mode: "exclusive" });
    const g = await r.join(GUEST);
    g.replica.sendPolicy({ t: "takeover-request", noteId: ID, requestId: "g1" });
    g.drop();
    expect(r.ownerPolicy.at(-1)).toEqual({ t: "takeover-withdrawn", noteId: ID, requestId: "g1" });
  });
});

describe("guest persistence", () => {
  it("a stored replica is shown at once and its offline changes go out on the next join", async () => {
    const store = new GuestStore(new MemoryYDocStore());
    const r = await rig();
    const g = await r.join(GUEST, { store, client: 30, peer: 150 });
    append(g.replica.ydoc, "kept\n");
    g.drop();
    append(g.replica.ydoc, "offline and stored\n");
    await g.replica.close();

    const view = new FakeView();
    const again = await GuestReplica.open({
      noteId: ID,
      hub: "vault-h",
      store,
      events: { conflict: () => undefined },
      newDoc: () => newNoteDoc(31),
    });
    again.setView(view);
    expect(view.doc).toBe(again.ydoc);
    expect(again.text()).toBe(`${FILE}kept\noffline and stored\n`);
    // Same connection handle: the hub ties the replica's client id to it for the session.
    connectLocal(r.host, again, GUEST, "editor", 150);
    expect(r.owner.text()).toBe(`${FILE}kept\noffline and stored\n`);
  });

  it("a replica for another hub is not loaded", async () => {
    const store = new GuestStore(new MemoryYDocStore());
    const r = await rig();
    const g = await r.join(GUEST, { store });
    await g.replica.close();
    const other = await GuestReplica.open({
      noteId: ID,
      hub: "vault-other",
      store,
      events: { conflict: () => undefined },
    });
    expect(other.text()).toBe("");
  });
});

describe("CollabEndpoint", () => {
  /** Two devices back to back: A hosts the note, B joins it. */
  async function pair() {
    const r = await rig();
    const pump = new Pump();
    const invites: PolicyMessage[] = [];
    let a: CollabEndpoint | null = null;
    let b: CollabEndpoint | null = null;
    const toB: CollabLink = {
      send: (ch, f) => {
        const c = f.slice();
        pump.run(() => b?.receive(ch, c));
      },
    };
    const toA: CollabLink = {
      send: (ch, f) => {
        const c = f.slice();
        pump.run(() => a?.receive(ch, c));
      },
    };
    const conflicts: string[] = [];
    const guest = await GuestReplica.open({
      noteId: ID,
      hub: "vault-h",
      store: null,
      events: { conflict: (text) => conflicts.push(text) },
      newDoc: () => newNoteDoc(40),
    });
    a = new CollabEndpoint(toB, {
      identity: GUEST,
      hostFor: (id) => (id === ID ? r.host : null),
      guestFor: () => null,
    });
    b = new CollabEndpoint(toA, {
      identity: HOST,
      hostFor: () => null,
      guestFor: (id) => (id === ID ? guest : null),
      invited: (m) => invites.push(m),
    });
    return { r, a, b, guest, invites, toA, toB, conflicts };
  }

  it("a guest joins through the device session and edits", async () => {
    const p = await pair();
    p.guest.attach(p.b.link);
    expect(p.guest.text()).toBe(FILE);
    append(p.guest.ydoc, "via the session\n");
    expect(p.r.owner.text()).toBe(`${FILE}via the session\n`);
    append(p.r.owner.ydoc, "back\n");
    expect(p.guest.text()).toBe(p.r.owner.text());
  });

  it("invitations go to `invited`", async () => {
    const p = await pair();
    const share: PolicyMessage = {
      t: "share",
      noteId: ID,
      hub: "vault-h",
      title: "T",
      mode: "co-edit",
    };
    p.toB.send("policy", encodePolicy(share));
    p.toB.send("policy", encodePolicy({ t: "unshare", noteId: ID }));
    expect(p.invites).toEqual([share, { t: "unshare", noteId: ID }]);
  });

  it("a join for a note that is not shared is refused", async () => {
    const p = await pair();
    const got: Uint8Array[] = [];
    const probe = new CollabEndpoint(
      { send: (_ch, f) => got.push(f) },
      { identity: GUEST, hostFor: () => null, guestFor: () => null },
    );
    probe.receive(
      "sync",
      encodeFrame({ kind: "subscribe", noteId: "nope", lineage: "", epoch: 0 }),
    );
    expect(got.map((f) => decodeFrame(f))).toEqual([
      { kind: "refused", noteId: "nope", reason: "unknown-note" },
    ]);
    expect(p.invites).toEqual([]);
  });

  it("a session-wide set-mode from the other device is refused", () => {
    const got: PolicyMessage[] = [];
    const e = new CollabEndpoint(
      { send: (_ch, f) => got.push(decodePolicy(f)!) },
      { identity: GUEST, hostFor: () => null, guestFor: () => null },
    );
    e.receive("policy", encodePolicy({ t: "set-mode", mode: "view" }));
    e.receive("policy", encodePolicy({ t: "block", noteId: ID, blocked: true }));
    expect(got).toEqual([
      { t: "error", noteId: null, request: "set-mode", reason: "not-owner" },
      { t: "error", noteId: ID, request: "block", reason: "unknown-note" },
    ]);
  });

  it("closing the device session leaves the hub", async () => {
    const p = await pair();
    p.guest.attach(p.b.link);
    expect(p.r.host.isConnected(p.a.peer)).toBe(true);
    p.a.close();
    expect(p.r.host.isConnected(p.a.peer)).toBe(false);
  });
});
