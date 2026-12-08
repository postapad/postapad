// The TypeScript hub (docs/SYNC.md sections 5 to 7 and 10): the shared corpus through the hub, frame decoding, join,
// forwarding, identity, policy, external changes, lineages and persistence.
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  IndexedDbYDocStore,
  MemoryYDocStore,
  NoteHub,
  ORIGIN,
  SYNC_MESSAGE,
  bodyOf,
  decodePolicyMessage,
  decodeFrame,
  encodeFrame,
  materialize,
  newNoteDoc,
  HubOpenRefused,
  openNoteHub,
  persistHub,
  readAuthors,
  type HubOptions,
  type HubOutput,
  type IdbFactoryLike,
  type Outgoing,
  type PolicyMessage,
  type Role,
  type SyncFrame,
} from "../src/index";
import { HUB_OPS, runScenario, type Scenario } from "./scenario-runner";

const ID = "01JF0000000000000000000001";
const INFO = { noteId: ID, lineage: "01JF00000000000000000000A1", epoch: 1 };
const FILE = `---\nid: ${ID}\ntitle: T\n---\nline1\nline2\nline3\n`;
const HOST = { deviceId: "host", name: "Host" };

const corpus = new URL("../../../fixtures/sync/", import.meta.url);
const load = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(name, corpus)), "utf8"));

describe("fixtures/sync/scenarios through the hub", () => {
  const dir = new URL("scenarios/", corpus);
  const files = readdirSync(fileURLToPath(dir))
    .filter((f) => f.endsWith(".json"))
    .sort();
  const scenarios = files.map((f) => load(`scenarios/${f}`) as Scenario);

  it("every hub-only op is known to the runner", () => {
    for (const sc of scenarios) {
      for (const s of sc.steps) if (HUB_OPS.has(s.op)) expect(sc.needs).toContain("hub");
    }
  });

  it.each(scenarios.map((sc) => [sc.id, sc] as const))("%s", (_id, sc) => {
    expect(runScenario(sc, { hub: true })).toEqual([]);
  });
});

describe("sync frames", () => {
  const c = load("frames.json") as { frames: { id: string; hex: string }[] };
  it.each(c.frames.map((x) => [x.id, x] as const))("decode and re-encode %s", (_id, x) => {
    const bytes = new Uint8Array(x.hex.split(" ").map((h) => parseInt(h, 16)));
    const f = decodeFrame(bytes);
    expect(f).not.toBeNull();
    expect([...encodeFrame(f!)]).toEqual([...bytes]);
  });

  it("unknown kinds and junk do not decode", () => {
    expect(decodeFrame(new Uint8Array([9, 0]))).toBeNull();
    expect(decodeFrame(new Uint8Array([3, 1, 65, 7, 0]))).toBeNull();
    expect(decodeFrame(new Uint8Array([0]))).toBeNull();
    // Trailing bytes are malformed.
    expect(decodeFrame(new Uint8Array([2, 1, 65, 0]))).toBeNull();
  });
});

function open(file = FILE, options: Partial<HubOptions> = {}): NoteHub {
  return NoteHub.open(file, INFO, { host: HOST, clientId: 1, ...options });
}

const subscribeFrame = (lineage = ""): Uint8Array =>
  encodeFrame({ kind: "subscribe", noteId: ID, lineage, epoch: 0 });

const updateFrame = (payload: Uint8Array, type: 0 | 1 | 2 = SYNC_MESSAGE.update): Uint8Array =>
  encodeFrame({ kind: "y", noteId: ID, type, payload });

/** Connects and subscribes `peer`; returns the guest replica that has synced the hub's state. */
function join(hub: NoteHub, peer: number, role: Role = "editor"): Y.Doc {
  hub.connect(peer, { deviceId: `device-${peer}`, name: `Guest ${peer}` }, role);
  const out = hub.handleFrame(peer, subscribeFrame());
  expect(out.refused).toBeUndefined();
  const doc = newNoteDoc(peer + 100);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(hub.ydoc), ORIGIN.remote);
  return doc;
}

/**
 * After a refusal a guest discards its replica and joins fresh (docs/SYNC.md 10.3): a new replica of the hub's state
 * with a new client id. Its old replica still holds the refused edit, which later edits would depend on.
 */
function rejoin(hub: NoteHub, client: number): Y.Doc {
  const doc = newNoteDoc(client);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(hub.ydoc), ORIGIN.remote);
  return doc;
}

/**
 * A replica that uses `client` although the hub's state already holds structs of it. Yjs moves a replica off its
 * client id when a received update brings that id, so the id is set back after the sync, as a forger would.
 */
function forge(hub: NoteHub, client: number): Y.Doc {
  const doc = newNoteDoc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(hub.ydoc), ORIGIN.remote);
  doc.clientID = client;
  return doc;
}

/** One local edit on a guest replica; returns the update the guest would send. */
function type(doc: Y.Doc, index: number, text: string): Uint8Array {
  const before = Y.encodeStateVector(doc);
  doc.transact(() => bodyOf(doc).insert(index, text), ORIGIN.local);
  return Y.encodeStateAsUpdate(doc, before);
}

const frames = (send: readonly Outgoing[]): SyncFrame[] =>
  send.flatMap((o) => (o.channel === "sync" ? [decodeFrame(o.frame)!] : []));

describe("join", () => {
  it("answers a subscribe with subscribed, the hub's step 1 and the policy state", () => {
    const hub = open();
    hub.connect(2, { deviceId: "d2", name: "Two" }, "editor");
    const out = hub.handleFrame(2, subscribeFrame());
    const [subscribed, step1] = frames(out.send);
    expect(subscribed).toMatchObject({ kind: "subscribed", lineage: INFO.lineage, access: "edit" });
    expect(step1).toMatchObject({ kind: "y", type: SYNC_MESSAGE.step1 });
    const policy = out.send.find((o) => o.channel === "policy");
    expect(policy).toMatchObject({
      to: { peer: 2 },
      message: { t: "state", mode: "co-edit", blocked: false, access: "edit", editor: null },
    });
  });

  it("answers a guest's step 1 with the missing state", () => {
    const hub = open();
    join(hub, 2);
    const out = hub.handleFrame(
      2,
      updateFrame(Y.encodeStateVector(newNoteDoc()), SYNC_MESSAGE.step1),
    );
    const f = frames(out.send)[0];
    expect(f).toMatchObject({ kind: "y", type: SYNC_MESSAGE.step2 });
    const fresh = newNoteDoc(9);
    Y.applyUpdate(fresh, (f as Extract<SyncFrame, { kind: "y" }>).payload);
    expect(materialize(fresh)).toBe(FILE);
  });

  it("a viewer gets read access and may still send its empty step 2", () => {
    const hub = open();
    const viewer = join(hub, 2, "viewer");
    expect(hub.policyStateOf(2).access).toBe("read");
    const empty = Y.encodeStateAsUpdate(newNoteDoc(5), Y.encodeStateVector(viewer));
    expect(hub.handleFrame(2, updateFrame(empty, SYNC_MESSAGE.step2)).refused).toBeUndefined();
    expect(hub.handleFrame(2, updateFrame(type(viewer, 0, "x"))).refused).toBe("role-viewer");
    expect(hub.text()).toBe(FILE);
  });

  it("refuses frames before a subscribe, for another note, and junk", () => {
    const hub = open();
    hub.connect(2, { deviceId: "d2", name: "Two" }, "editor");
    expect(hub.handleFrame(2, updateFrame(new Uint8Array([0, 0]))).refused).toBe("unknown-note");
    expect(
      hub.handleFrame(2, encodeFrame({ kind: "subscribe", noteId: "other", lineage: "", epoch: 0 }))
        .refused,
    ).toBe("unknown-note");
    expect(hub.handleFrame(2, new Uint8Array([42])).refused).toBe("malformed");
    expect(hub.handleFrame(99, subscribeFrame()).refused).toBe("unknown-note");
  });

  it("refuses a participant beyond the limit", () => {
    const hub = open(FILE, { limits: { maxParticipants: 1 } });
    join(hub, 2);
    hub.connect(3, { deviceId: "d3", name: "Three" }, "editor");
    expect(hub.handleFrame(3, subscribeFrame()).refused).toBe("full");
  });

  it("tells a guest with another lineage where it stands", () => {
    const hub = open();
    hub.connect(2, { deviceId: "d2", name: "Two" }, "editor");
    const out = hub.handleFrame(2, subscribeFrame("01JF00000000000000000000ZZ"));
    expect(frames(out.send)).toEqual([
      expect.objectContaining({ kind: "lineage-changed", lineage: INFO.lineage, epoch: 1 }),
    ]);
    expect(hub.subscriberCount()).toBe(0);
  });
});

describe("guest updates", () => {
  it("applies, forwards to the others, stamps the author and queues one write", () => {
    const hub = open();
    const a = join(hub, 2);
    join(hub, 3);
    const out = hub.handleFrame(2, updateFrame(type(a, 0, "A")));
    expect(out.refused).toBeUndefined();
    expect(out.changed).toBe(true);
    expect(out.stateChanged).toBe(true);
    expect(hub.text()).toBe(FILE.replace("line1", "Aline1"));
    expect(out.send[0]).toMatchObject({ channel: "sync", to: { except: 2 } });
    expect(readAuthors(hub.ydoc).get(102)).toEqual({ deviceId: "device-2", name: "Guest 2" });

    const w = hub.takeWrite()!;
    expect(w.text).toBe(hub.text());
    expect(w.base).toBe(FILE);
    expect(w.authors).toEqual([{ kind: "device", deviceId: "device-2", name: "Guest 2" }]);
    expect(hub.takeWrite()).toBeNull();
    hub.written(w);
    expect(hub.takeWrite()).toBeNull();
  });

  it("collects every author between two writes", () => {
    const hub = open();
    const a = join(hub, 2);
    const b = join(hub, 3);
    hub.handleFrame(2, updateFrame(type(a, 0, "A")));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(hub.ydoc), ORIGIN.remote);
    hub.handleFrame(3, updateFrame(type(b, 0, "B")));
    const w = hub.takeWrite()!;
    expect(w.authors.map((x) => x.name).sort()).toEqual(["Guest 2", "Guest 3"]);
  });

  it("keeps an existing author stamp", () => {
    const hub = open();
    const a = join(hub, 2);
    hub.handleFrame(2, updateFrame(type(a, 0, "A")));
    hub.handleFrame(2, updateFrame(type(a, 0, "B")));
    expect(readAuthors(hub.ydoc).get(102)?.name).toBe("Guest 2");
  });

  it("ignores a re-sent update", () => {
    const hub = open();
    const a = join(hub, 2);
    const u = type(a, 0, "A");
    hub.handleFrame(2, updateFrame(u));
    const again = hub.handleFrame(2, updateFrame(u));
    expect(again.refused).toBeUndefined();
    expect(again.send).toEqual([]);
    expect(hub.text()).toBe(FILE.replace("line1", "Aline1"));
  });

  it("refuses an item the hub holds in part when the rest would start inside a surrogate pair", () => {
    const hub = open();
    const a = join(hub, 2);
    const u = type(a, 0, "A");
    expect(hub.handleFrame(2, updateFrame(u)).refused).toBeUndefined();
    // The same id with "😀" (2 units): the hub knows its first unit, so both libraries cut the pair.
    expect(Array.from(u.slice(-3))).toEqual([1, 0x41, 0]);
    const pair = new Uint8Array([...u.slice(0, -3), 4, 0xf0, 0x9f, 0x98, 0x80, 0]);
    expect(hub.handleFrame(2, updateFrame(pair)).refused).toBe("split-character");
    expect(hub.text()).toBe(FILE.replace("line1", "Aline1"));
  });

  it("refuses a client id another connection uses", () => {
    const hub = open();
    const a = join(hub, 2);
    const thief = newNoteDoc(102);
    Y.applyUpdate(thief, Y.encodeStateAsUpdate(hub.ydoc), ORIGIN.remote);
    hub.handleFrame(2, updateFrame(type(a, 0, "A")));
    hub.connect(3, { deviceId: "device-3", name: "Guest 3" }, "editor");
    hub.handleFrame(3, subscribeFrame());
    thief.transact(() => bodyOf(thief).insert(0, "xx"), ORIGIN.local);
    thief.transact(() => bodyOf(thief).insert(0, "yy"), ORIGIN.local);
    const out = hub.handleFrame(
      3,
      updateFrame(Y.encodeStateAsUpdate(thief, Y.encodeStateVector(hub.ydoc))),
    );
    expect(out.refused).toBe("client-id-taken");
    expect(hub.text()).toBe(FILE.replace("line1", "Aline1"));
  });

  it("refuses the hub's own client id", () => {
    const hub = open();
    join(hub, 2);
    const forged = forge(hub, 1);
    forged.transact(() => bodyOf(forged).insert(0, "x"), ORIGIN.local);
    forged.transact(() => bodyOf(forged).insert(0, "y"), ORIGIN.local);
    const out = hub.handleFrame(
      2,
      updateFrame(Y.encodeStateAsUpdate(forged, Y.encodeStateVector(hub.ydoc))),
    );
    expect(out.refused).toBe("client-id-taken");
  });

  it("a guest that reconnects keeps its client id", () => {
    const hub = open();
    const a = join(hub, 2);
    hub.handleFrame(2, updateFrame(type(a, 0, "A")));
    hub.disconnect(2);
    hub.connect(5, { deviceId: "device-2", name: "Guest 2" }, "editor");
    hub.handleFrame(5, subscribeFrame());
    expect(hub.handleFrame(5, updateFrame(type(a, 0, "B"))).refused).toBeUndefined();
    // Another device may not take the stamped id over.
    hub.connect(6, { deviceId: "device-9", name: "Other" }, "editor");
    hub.handleFrame(6, subscribeFrame());
    hub.disconnect(5);
    const thief = forge(hub, 102);
    thief.transact(() => bodyOf(thief).insert(0, "x"), ORIGIN.local);
    thief.transact(() => bodyOf(thief).insert(0, "y"), ORIGIN.local);
    const out = hub.handleFrame(
      6,
      updateFrame(Y.encodeStateAsUpdate(thief, Y.encodeStateVector(hub.ydoc))),
    );
    // The thief's ids continue the stamped client's clock, so they are new structs of client 102.
    expect(out.refused).toBe("client-id-taken");
  });

  it("refuses by size and by rate, then accepts again in the next window", () => {
    const hub = open(FILE, { limits: { maxUpdateBytes: 64, maxUpdatesPerWindow: 1 } });
    const a = join(hub, 2);
    expect(hub.handleFrame(2, updateFrame(type(a, 0, "x".repeat(200)))).refused).toBe("too-large");
    const b = join(hub, 3);
    expect(hub.handleFrame(3, updateFrame(type(b, 0, "1"))).refused).toBeUndefined();
    expect(hub.handleFrame(3, updateFrame(type(b, 0, "2"))).refused).toBe("rate-limited");
    hub.endRateWindow();
    const b2 = rejoin(hub, 203);
    expect(hub.handleFrame(3, updateFrame(type(b2, 0, "3"))).refused).toBeUndefined();
  });

  it("asks a guest with a gap to resync and changes nothing", () => {
    const hub = open();
    const a = join(hub, 2);
    type(a, 0, "lost");
    // The second update alone depends on the first edit, which the hub never got.
    const second = type(a, 0, "late");
    const out = hub.handleFrame(2, updateFrame(second));
    expect(out.refused).toBe("incomplete");
    expect(frames(out.send).map((f) => f.kind)).toEqual(["refused", "y"]);
    expect(hub.text()).toBe(FILE);
  });
});

describe("policy", () => {
  it("block refuses non-owners; the owner still edits", () => {
    const hub = open();
    const a = join(hub, 2);
    const owner = join(hub, 3, "owner");
    const out = hub.setBlocked(true);
    expect(
      out.send.map((o) =>
        o.channel === "policy" && o.message.t === "state" ? o.message.access : null,
      ),
    ).toEqual(["read", "edit"]);
    expect(hub.handleFrame(2, updateFrame(type(a, 0, "x"))).refused).toBe("policy-blocked");
    expect(hub.handleFrame(3, updateFrame(type(owner, 0, "y"))).refused).toBeUndefined();
    hub.setBlocked(false);
    const a2 = rejoin(hub, 202);
    expect(hub.handleFrame(2, updateFrame(type(a2, 0, "z"))).refused).toBeUndefined();
  });

  it("view mode lets only the owner edit", () => {
    const hub = open();
    const a = join(hub, 2);
    const owner = join(hub, 3, "owner");
    hub.setMode("view");
    expect(hub.handleFrame(2, updateFrame(type(a, 0, "x"))).refused).toBe("policy-view");
    expect(hub.handleFrame(3, updateFrame(type(owner, 0, "y"))).refused).toBeUndefined();
  });

  it("exclusive mode has one editor, handed over and released", () => {
    const hub = open();
    const a = join(hub, 2);
    const b = join(hub, 3);
    hub.setMode("exclusive");
    expect(hub.currentEditor()).toBe(2);
    expect(hub.policyStateOf(3)).toMatchObject({ access: "read", editor: "device-2" });
    expect(hub.handleFrame(3, updateFrame(type(b, 0, "x"))).refused).toBe("policy-exclusive");
    expect(hub.handleFrame(2, updateFrame(type(a, 0, "y"))).refused).toBeUndefined();
    hub.takeoverRequest(3, "r");
    hub.takeoverAnswer(2, "r", true);
    expect(hub.currentEditor()).toBe(3);
    const b2 = rejoin(hub, 203);
    expect(hub.handleFrame(3, updateFrame(type(b2, 0, "z"))).refused).toBeUndefined();
    hub.disconnect(3);
    expect(hub.currentEditor()).toBe(2);
    hub.setMode("co-edit");
    expect(hub.currentEditor()).toBeNull();
  });

  it("a live role change applies to the next message and moves the editor", () => {
    const hub = open();
    const a = join(hub, 2);
    join(hub, 3);
    expect(hub.subscribers()).toEqual([2, 3]);
    hub.setMode("exclusive");
    expect(hub.currentEditor()).toBe(2);
    const out = hub.setRole(2, "viewer");
    expect(hub.currentEditor()).toBe(3);
    expect(out.send.filter((o) => o.channel === "policy")).toHaveLength(2);
    expect(hub.handleFrame(2, updateFrame(type(a, 0, "x"))).refused).toBe("role-viewer");
    hub.setMode("co-edit");
    hub.setRole(2, "editor");
    expect(hub.handleFrame(2, updateFrame(type(rejoin(hub, 202), 0, "y"))).refused).toBeUndefined();
  });
});

describe("awareness", () => {
  const awareness = (client: number, clock: number, state: unknown): Uint8Array => {
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, 1);
    encoding.writeVarUint(e, client);
    encoding.writeVarUint(e, clock);
    encoding.writeVarString(e, JSON.stringify(state));
    return encoding.toUint8Array(e);
  };
  const entries = (frame: Uint8Array): { client: number; json: string }[] => {
    const d = decoding.createDecoder(frame);
    expect(decoding.readVarString(d)).toBe(ID);
    const n = decoding.readVarUint(d);
    const out: { client: number; json: string }[] = [];
    for (let i = 0; i < n; i++) {
      const client = decoding.readVarUint(d);
      decoding.readVarUint(d);
      out.push({ client, json: decoding.readVarString(d) });
    }
    return out;
  };

  it("replaces the user with the authenticated identity", () => {
    const hub = open();
    join(hub, 2);
    join(hub, 3);
    const out = hub.handleAwareness(
      2,
      awareness(102, 1, { user: { name: "Mallory", deviceId: "x", color: "#d33" }, cursor: null }),
    );
    expect(out.refused).toBeUndefined();
    const sent = out.send[0] as Outgoing & { channel: "awareness" };
    expect(sent.to).toEqual({ except: 2 });
    const state = JSON.parse(entries(sent.frame)[0]!.json) as Record<string, unknown>;
    expect(state).toEqual({
      user: { deviceId: "device-2", name: "Guest 2", color: "#d33" },
      cursor: null,
    });
  });

  it("refuses someone else's client id and the hub's", () => {
    const hub = open();
    join(hub, 2);
    join(hub, 3);
    hub.handleAwareness(2, awareness(102, 1, { user: {} }));
    expect(hub.handleAwareness(3, awareness(102, 2, { user: {} })).refused).toBe("client-id-taken");
    expect(hub.handleAwareness(3, awareness(1, 1, { user: {} })).refused).toBe("client-id-taken");
  });

  it("clears a guest's states for the others when it leaves, and sends the rest to a newcomer", () => {
    const hub = open();
    join(hub, 2);
    join(hub, 3);
    hub.handleAwareness(2, awareness(102, 1, { user: {} }));
    hub.connect(4, { deviceId: "d4", name: "Four" }, "editor");
    const joined = hub.handleFrame(4, subscribeFrame());
    expect(joined.send.some((o) => o.channel === "awareness" && o.to !== "all")).toBe(true);
    const out = hub.disconnect(2);
    const sent = out.send[0] as Outgoing & { channel: "awareness" };
    expect(entries(sent.frame)).toEqual([{ client: 102, json: "null" }]);
  });
});

describe("host edits", () => {
  it("goes to every subscriber with the host as author", () => {
    const hub = open();
    join(hub, 2);
    const out = hub.localEdit((doc) => bodyOf(doc).insert(0, "H"));
    expect(out.changed).toBe(true);
    expect(out.send.every((o) => o.to === "all")).toBe(true);
    expect(readAuthors(hub.ydoc).get(1)).toEqual(HOST);
    expect(hub.takeWrite()!.authors).toEqual([{ kind: "device", deviceId: "host", name: "Host" }]);
  });
});

describe("external changes", () => {
  it("does not overwrite an unwritten change: flush first", () => {
    const hub = open();
    const a = join(hub, 2);
    hub.handleFrame(2, updateFrame(type(a, 0, "A")));
    const external = FILE.replace("line3", "line3 external");
    expect(hub.externalChange(external).kind).toBe("flush-first");
    expect(hub.text()).toBe(FILE.replace("line1", "Aline1"));

    const w = hub.takeWrite()!;
    // While the write is in flight the answer is the same.
    expect(hub.externalChange(external).kind).toBe("flush-first");
    hub.written(w);
    // The echo of the hub's own write is not a change.
    expect(hub.externalChange(w.text).kind).toBe("unchanged");
    const r = hub.externalChange(w.text.replace("line3", "line3 external"));
    expect(r.kind).toBe("rebased");
    expect(hub.text()).toBe(w.text.replace("line3", "line3 external"));
    expect(hub.takeWrite()).toBeNull();
  });

  it("rebases onto an edit made while nothing is pending and tells the guests", () => {
    const hub = open();
    const a = join(hub, 2);
    const external = FILE.replace("line2", "line2 changed");
    const r = hub.externalChange(external);
    expect(r.kind).toBe("rebased");
    if (r.kind === "rebased") {
      expect(r.out.send.length).toBeGreaterThan(0);
      for (const o of r.out.send) {
        const f = decodeFrame((o as Outgoing & { channel: "sync" }).frame) as Extract<
          SyncFrame,
          { kind: "y" }
        >;
        Y.applyUpdate(a, f.payload, ORIGIN.remote);
      }
    }
    expect(materialize(a)).toBe(external);
    expect(hub.externalChange(external).kind).toBe("unchanged");
  });

  it("asks for a new lineage when the change cannot be expressed", () => {
    const hub = open();
    expect(hub.externalChange("﻿" + FILE).kind).toBe("new-lineage");
    expect(hub.text()).toBe(FILE);
  });

  it("merges the hub's change with an external one after a revision conflict", () => {
    const hub = open();
    const a = join(hub, 2);
    hub.handleFrame(2, updateFrame(type(a, 0, "A")));
    const w = hub.takeWrite()!;
    const external = FILE.replace("line3", "line3 external");
    const r = hub.resolveWriteConflict(w, external);
    expect(r.kind).toBe("merged");
    expect(hub.text()).toBe(external.replace("line1", "Aline1"));
    const again = hub.takeWrite()!;
    expect(again.text).toBe(hub.text());
    expect(again.base).toBe(external);
  });

  it("keeps the hub's text and hands back the external text on overlapping changes", () => {
    const hub = open();
    const a = join(hub, 2);
    hub.handleFrame(2, updateFrame(type(a, 0, "A")));
    const w = hub.takeWrite()!;
    const external = FILE.replace("line1", "line1 external");
    const r = hub.resolveWriteConflict(w, external);
    expect(r).toEqual({ kind: "conflict", external });
    expect(hub.text()).toBe(FILE.replace("line1", "Aline1"));
    expect(hub.takeWrite()).not.toBeNull();
  });
});

describe("lineages", () => {
  it("starts a new lineage, tells subscribers and sends the old end state to a stale guest", () => {
    const hub = open();
    join(hub, 2);
    const out = hub.startNewLineage(FILE, "01JF00000000000000000000B2");
    expect(frames(out.send)).toEqual([
      expect.objectContaining({
        kind: "lineage-changed",
        lineage: "01JF00000000000000000000B2",
        epoch: 2,
      }),
    ]);
    expect(hub.lineage).toEqual({ noteId: ID, lineage: "01JF00000000000000000000B2", epoch: 2 });
    expect(hub.subscriberCount()).toBe(0);

    const stale = hub.handleFrame(2, subscribeFrame(INFO.lineage));
    const f = frames(stale.send)[0] as Extract<SyncFrame, { kind: "lineage-changed" }>;
    expect(f.lineage).toBe("01JF00000000000000000000B2");
    expect(f.stateVector.length).toBeGreaterThan(1);

    const fresh = hub.handleFrame(2, subscribeFrame());
    expect(frames(fresh.send)[0]).toMatchObject({ kind: "subscribed", epoch: 2 });
  });

  it("will not start a lineage over an unwritten change", () => {
    const hub = open();
    const a = join(hub, 2);
    hub.handleFrame(2, updateFrame(type(a, 0, "A")));
    expect(() => hub.startNewLineage(hub.text(), "01JF00000000000000000000B2")).toThrow();
  });

  it("does not compact a small document", () => {
    expect(open().compactIfIdle("01JF00000000000000000000B2")).toBe(false);
  });
});

describe("persistence", () => {
  const options: HubOptions = { host: HOST };
  let n = 0;
  const newLineageId = (): string => `01JF00000000000000000001${String(++n).padStart(2, "0")}`;

  it("keeps the lineage when the file is unchanged, rebases a small edit, restarts on a big one", async () => {
    const store = new MemoryYDocStore();
    const first = await openNoteHub({
      store,
      hubId: "vault",
      noteId: ID,
      file: FILE,
      newLineageId,
      hub: options,
    });
    expect(first.lineage.epoch).toBe(1);
    await persistHub(first, store, "vault");

    const same = await openNoteHub({
      store,
      hubId: "vault",
      noteId: ID,
      file: FILE,
      newLineageId,
      hub: options,
    });
    expect(same.lineage).toEqual(first.lineage);

    const edited = FILE.replace("line2", "line2 changed");
    const rebased = await openNoteHub({
      store,
      hubId: "vault",
      noteId: ID,
      file: edited,
      newLineageId,
      hub: options,
    });
    expect(rebased.lineage).toEqual(first.lineage);
    expect(rebased.text()).toBe(edited);

    const restarted = await openNoteHub({
      store,
      hubId: "vault",
      noteId: ID,
      file: "﻿" + FILE,
      newLineageId,
      hub: options,
    });
    expect(restarted.lineage.epoch).toBe(2);
    expect(restarted.lineage.lineage).not.toBe(first.lineage.lineage);
    expect(restarted.text()).toBe("﻿" + FILE);
  });

  describe("state with changes the file never got", () => {
    const base = { hubId: "vault", noteId: ID, newLineageId, hub: options };

    /** A hub with an unwritten edit whose state was saved while the file still held `FILE`. */
    async function savedAhead(store: MemoryYDocStore): Promise<string> {
      const hub = open();
      hub.localEdit((doc) => bodyOf(doc).insert(0, "H"));
      expect(hub.unwritten()).toBe(true);
      await persistHub(hub, store, "vault");
      const rec = await store.get("vault", ID);
      expect(rec?.base).toBe(FILE);
      expect(rec?.dirty).toBe(true);
      return hub.text();
    }

    it("keeps the change and writes it again when the file is as it was saved", async () => {
      const store = new MemoryYDocStore();
      const typed = await savedAhead(store);
      const hub = await openNoteHub({ ...base, store, file: FILE });
      expect(hub.text()).toBe(typed);
      expect(hub.unwritten()).toBe(true);
      expect(hub.takeWrite()?.text).toBe(typed);
    });

    it("merges with an outside edit of other lines", async () => {
      const store = new MemoryYDocStore();
      await savedAhead(store);
      const outside = FILE.replace("line3", "line3 outside");
      const hub = await openNoteHub({ ...base, store, file: outside });
      expect(hub.text()).toBe(FILE.replace("line1", "Hline1").replace("line3", "line3 outside"));
      expect(hub.unwritten()).toBe(true);
      const rec = await store.get("vault", ID);
      expect(rec?.base).toBe(outside);
      expect(rec?.dirty).toBe(true);
    });

    it("keeps its text as a copy when an outside edit overlaps, and the file wins", async () => {
      const store = new MemoryYDocStore();
      const typed = await savedAhead(store);
      const outside = FILE.replace("line1", "other1");
      const copies: string[] = [];
      const hub = await openNoteHub({
        ...base,
        store,
        file: outside,
        keepCopy: (text) => {
          copies.push(text);
          return Promise.resolve(true);
        },
      });
      expect(copies).toEqual([typed]);
      expect(hub.text()).toBe(outside);
      expect(hub.unwritten()).toBe(false);
      // Opened once more, the state no longer holds the text: no second copy.
      const again = await openNoteHub({
        ...base,
        store,
        file: outside,
        keepCopy: () => Promise.reject(new Error("no second copy")),
      });
      expect(again.text()).toBe(outside);
    });

    it("refuses to open when the copy cannot be kept, and leaves the saved state alone", async () => {
      const store = new MemoryYDocStore();
      await savedAhead(store);
      const before = await store.get("vault", ID);
      const outside = FILE.replace("line1", "other1");
      await expect(openNoteHub({ ...base, store, file: outside })).rejects.toThrow(HubOpenRefused);
      await expect(
        openNoteHub({ ...base, store, file: outside, keepCopy: () => Promise.resolve(false) }),
      ).rejects.toThrow(HubOpenRefused);
      expect(await store.get("vault", ID)).toBe(before);
    });

    it("a held hub is found again: the disk text it remembers is the old one", () => {
      const hub = open();
      hub.localEdit((doc) => bodyOf(doc).insert(0, "H"));
      const w = hub.takeWrite()!;
      const outside = FILE.replace("line1", "other1");
      expect(hub.resolveWriteConflict(w, outside).kind).toBe("conflict");
      hub.holdUnwritten(w.base);
      expect(hub.unwritten()).toBe(true);
      expect(hub.diskBase()).toBe(FILE);
    });
  });

  it("a store for another hub is not used", async () => {
    const store = new MemoryYDocStore();
    const first = open();
    await persistHub(first, store, "vault-a");
    const other = await openNoteHub({
      store,
      hubId: "vault-b",
      noteId: ID,
      file: FILE,
      newLineageId,
      hub: options,
    });
    expect(other.lineage.epoch).toBe(1);
    expect(other.lineage.lineage).not.toBe(INFO.lineage);
  });
});

/** A minimal in-memory IndexedDB: one object store keyed by `[hub, noteId]`. */
function fakeIndexedDb(): IdbFactoryLike & { opened: string[] } {
  const rows = new Map<string, unknown>();
  const opened: string[] = [];
  const key = (k: readonly string[]): string => JSON.stringify(k);
  return {
    opened,
    open(name: string, version: number) {
      opened.push(`${name}@${version}`);
      const db = {
        objectStoreNames: { contains: () => false },
        createObjectStore: () => ({}),
        close: () => undefined,
        onversionchange: null as (() => void) | null,
        transaction: () => {
          const tx = {
            error: null as unknown,
            oncomplete: null as (() => void) | null,
            onerror: null as (() => void) | null,
            onabort: null as (() => void) | null,
            objectStore: () => ({
              get: (k: readonly string[]) => ({ result: rows.get(key(k)), error: null }) as never,
              put: (v: unknown) => {
                const r = v as { hub: string; noteId: string };
                rows.set(key([r.hub, r.noteId]), v);
                return { result: undefined, error: null } as never;
              },
              delete: (k: readonly string[]) => {
                rows.delete(key(k));
                return { result: undefined, error: null } as never;
              },
            }),
          };
          queueMicrotask(() => tx.oncomplete?.());
          return tx;
        },
      };
      const req = {
        result: db,
        error: null as unknown,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onupgradeneeded: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

describe("IndexedDB store", () => {
  it("opens postapad-ydocs and round-trips a record", async () => {
    const factory = fakeIndexedDb();
    const store = new IndexedDbYDocStore(factory);
    expect(await store.get("vault", ID)).toBeNull();
    const hub = open();
    await persistHub(hub, store, "vault");
    const back = await store.get("vault", ID);
    expect(back).toMatchObject({ hub: "vault", noteId: ID, lineage: INFO.lineage, epoch: 1 });
    expect(back?.base).toBe(FILE);
    const doc = newNoteDoc(7);
    Y.applyUpdate(doc, back!.update);
    expect(materialize(doc)).toBe(FILE);
    await store.delete("vault", ID);
    expect(await store.get("vault", ID)).toBeNull();
    expect(factory.opened).toEqual(["postapad-ydocs@1"]);
  });
});

/** The policy messages of an output as [recipient, message], in send order. */
const policyOf = (out: HubOutput): [number, PolicyMessage][] =>
  out.send.flatMap((o) =>
    o.channel === "policy" && typeof o.to === "object" && "peer" in o.to
      ? [[o.to.peer, o.message] as [number, PolicyMessage]]
      : [],
  );
const result = (requestId: string, granted: boolean): PolicyMessage => ({
  t: "takeover-result",
  noteId: ID,
  requestId,
  granted,
});
const ask = (requestId: string, peer: number): PolicyMessage => ({
  t: "takeover-ask",
  noteId: ID,
  requestId,
  from: { deviceId: `device-${peer}`, name: `Guest ${peer}` },
});
const error = (reason: string, noteId: string = ID): PolicyMessage => ({
  t: "error",
  noteId,
  request: "takeover-request",
  reason,
});
const withdrawn = (requestId: string): PolicyMessage => ({
  t: "takeover-withdrawn",
  noteId: ID,
  requestId,
});
const stateRecipients = (msgs: [number, PolicyMessage][]): number[] =>
  msgs.filter(([, m]) => m.t === "state").map(([p]) => p);

describe("exclusive-mode handover", () => {
  it("asks the holder, who decides; nothing is stolen", () => {
    const hub = open();
    join(hub, 2, "owner");
    const a = join(hub, 3);
    join(hub, 4);
    hub.setMode("exclusive");
    expect(hub.currentEditor()).toBe(2);
    expect(policyOf(hub.takeoverRequest(3, "r1"))).toEqual([[2, ask("r1", 3)]]);
    expect(hub.currentEditor()).toBe(2);
    expect(hub.takeoverRequest(3, "r1").send).toEqual([]);
    expect(hub.takeoverAnswer(3, "r1", true).send).toEqual([]);
    expect(hub.takeoverAnswer(4, "r1", true).send).toEqual([]);
    expect(hub.takeoverAnswer(2, "nope", true).send).toEqual([]);
    expect(hub.currentEditor()).toBe(2);
    expect(policyOf(hub.takeoverAnswer(2, "r1", false))).toEqual([[3, result("r1", false)]]);
    expect(hub.currentEditor()).toBe(2);
    hub.takeoverRequest(3, "r2");
    const msgs = policyOf(hub.takeoverAnswer(2, "r2", true));
    expect(msgs[0]).toEqual([3, result("r2", true)]);
    expect(stateRecipients(msgs)).toEqual([2, 3, 4]);
    expect(hub.currentEditor()).toBe(3);
    expect(hub.policyStateOf(4).editor).toBe("device-3");
    expect(hub.handleFrame(3, updateFrame(type(a, 0, "x"))).refused).toBeUndefined();
    expect(hub.openTakeovers()).toEqual([]);
  });

  it("a newer request replaces the older one of the same device", () => {
    const hub = open();
    join(hub, 2, "owner");
    join(hub, 3);
    hub.setMode("exclusive");
    hub.takeoverRequest(3, "r1");
    expect(policyOf(hub.takeoverRequest(3, "r2"))).toEqual([
      [3, result("r1", false)],
      [2, withdrawn("r1")],
      [2, ask("r2", 3)],
    ]);
    expect(hub.openTakeovers()).toEqual([{ requester: 3, requestId: "r2" }]);
    expect(hub.takeoverAnswer(2, "r1", true).send).toEqual([]);
    expect(hub.currentEditor()).toBe(2);
    // A second connection of the same device replaces it too.
    hub.connect(5, { deviceId: "device-3", name: "Guest 3" }, "editor");
    hub.handleFrame(5, subscribeFrame());
    expect(policyOf(hub.takeoverRequest(5, "r3"))).toEqual([
      [3, result("r2", false)],
      [2, withdrawn("r2")],
      [2, ask("r3", 3)],
    ]);
    expect(hub.openTakeovers()).toEqual([{ requester: 5, requestId: "r3" }]);
  });

  it("answers requests that cannot be asked with an error", () => {
    const hub = open();
    join(hub, 2, "owner");
    join(hub, 3);
    join(hub, 4, "viewer");
    hub.connect(5, { deviceId: "device-5", name: "Guest 5" }, "editor");
    expect(policyOf(hub.takeoverRequest(3, "r"))).toEqual([[3, error("not-exclusive")]]);
    hub.setMode("exclusive");
    expect(policyOf(hub.takeoverRequest(4, "r"))).toEqual([[4, error("role-viewer")]]);
    expect(policyOf(hub.takeoverRequest(5, "r"))).toEqual([[5, error("unknown-note")]]);
    const own = policyOf(hub.takeoverRequest(2, "r"));
    expect(own[0]).toEqual([2, result("r", true)]);
    expect(stateRecipients(own)).toEqual([2, 3, 4]);
    const other = {
      t: "takeover-request",
      noteId: "01JF0000000000000000000009",
      requestId: "r",
    } as const;
    expect(policyOf(hub.handlePolicy(3, other)!)).toEqual([
      [3, error("unknown-note", other.noteId)],
    ]);
    expect(hub.handlePolicy(2, { t: "set-mode", mode: "view" })).toBeNull();
    const req = { t: "takeover-request", noteId: ID, requestId: "q" } as const;
    expect(policyOf(hub.handlePolicy(3, req)!)).toEqual([[2, ask("q", 3)]]);
  });

  it("cancel, leaving and a mode change end requests", () => {
    const hub = open();
    join(hub, 2, "owner");
    join(hub, 3);
    join(hub, 4);
    hub.setMode("exclusive");
    hub.takeoverRequest(3, "r1");
    expect(policyOf(hub.takeoverCancel(3, "r1"))).toEqual([[2, withdrawn("r1")]]);
    expect(hub.takeoverCancel(3, "r1").send).toEqual([]);
    expect(hub.takeoverAnswer(2, "r1", true).send).toEqual([]);
    expect(hub.currentEditor()).toBe(2);
    hub.takeoverRequest(4, "r2");
    expect(policyOf(hub.disconnect(4))).toEqual([[2, withdrawn("r2")]]);
    expect(hub.openTakeovers()).toEqual([]);
    hub.takeoverRequest(3, "r3");
    const left = policyOf(hub.disconnect(2));
    expect(hub.currentEditor()).toBe(3);
    expect(stateRecipients(left)).toEqual([3]);
    expect(left.at(-1)).toEqual([3, result("r3", true)]);
    join(hub, 6);
    hub.takeoverRequest(6, "r4");
    const coEdit = policyOf(hub.setMode("co-edit"));
    expect(stateRecipients(coEdit)).toEqual([3, 6]);
    expect(coEdit.slice(-2)).toEqual([
      [6, result("r4", false)],
      [3, withdrawn("r4")],
    ]);
    expect(hub.openTakeovers()).toEqual([]);
  });

  it("a new holder is asked; a demoted requester is answered", () => {
    const hub = open();
    join(hub, 2);
    join(hub, 3);
    join(hub, 4);
    hub.setMode("exclusive");
    expect(hub.currentEditor()).toBe(2);
    hub.takeoverRequest(3, "a");
    hub.takeoverRequest(4, "b");
    const msgs = policyOf(hub.takeoverAnswer(2, "a", true));
    expect(msgs[0]).toEqual([3, result("a", true)]);
    expect(msgs.slice(-2)).toEqual([
      [2, withdrawn("b")],
      [3, ask("b", 4)],
    ]);
    expect(hub.takeoverAnswer(2, "b", true).send).toEqual([]);
    expect(policyOf(hub.setRole(4, "viewer")).slice(-2)).toEqual([
      [4, result("b", false)],
      [3, withdrawn("b")],
    ]);
    expect(hub.openTakeovers()).toEqual([]);
  });

  it("a new lineage ends open requests", () => {
    const hub = open();
    join(hub, 2, "owner");
    join(hub, 3);
    hub.setMode("exclusive");
    hub.takeoverRequest(3, "r");
    const out = hub.startNewLineage(FILE, "01JF00000000000000000000B2");
    expect(policyOf(out)).toEqual([
      [3, result("r", false)],
      [2, withdrawn("r")],
    ]);
    expect(hub.openTakeovers()).toEqual([]);
  });

  it("policy messages decode as the Rust twin does", () => {
    expect(decodePolicyMessage(JSON.stringify(ask("r", 3)))).toEqual(ask("r", 3));
    expect(
      decodePolicyMessage(
        '{"t":"state","noteId":"N","mode":"view","blocked":true,"access":"read","editor":null}',
      ),
    ).toEqual({
      t: "state",
      noteId: "N",
      mode: "view",
      blocked: true,
      access: "read",
      editor: null,
    });
    expect(
      decodePolicyMessage('{"t":"takeover-answer","noteId":"N","requestId":"r","accept":true}'),
    ).toEqual({ t: "takeover-answer", noteId: "N", requestId: "r", accept: true });
    expect(decodePolicyMessage('{"t":"nope"}')).toBeNull();
    expect(decodePolicyMessage('{"t":"set-mode","mode":"solo"}')).toBeNull();
    expect(
      decodePolicyMessage('{"t":"takeover-ask","noteId":"N","requestId":"r","from":[]}'),
    ).toBeNull();
    expect(decodePolicyMessage("not json")).toBeNull();
    expect(decodePolicyMessage(JSON.stringify(withdrawn("r")))).toEqual(withdrawn("r"));
    expect(decodePolicyMessage(JSON.stringify(error("not-owner")))).toEqual(error("not-owner"));
    expect(
      decodePolicyMessage('{"t":"error","noteId":null,"request":"set-mode","reason":"not-owner"}'),
    ).toEqual({ t: "error", noteId: null, request: "set-mode", reason: "not-owner" });
    // An error must say which note it is about (null when none).
    expect(decodePolicyMessage('{"t":"error","request":"block","reason":"not-owner"}')).toBeNull();
    const share = { t: "share", noteId: "N", hub: "V", title: "T", mode: "exclusive" } as const;
    expect(decodePolicyMessage(JSON.stringify(share))).toEqual(share);
    expect(decodePolicyMessage('{"t":"unshare","noteId":"N"}')).toEqual({
      t: "unshare",
      noteId: "N",
    });
  });
});

describe("updates from guests without write access", () => {
  it("are refused unread, never applied, and counted", () => {
    const hub = open(FILE, { limits: { maxUpdatesPerWindow: 3 } });
    const viewer = join(hub, 2, "viewer");
    // Junk is refused for the role, not as malformed: nothing decoded it.
    expect(hub.handleFrame(2, updateFrame(new Uint8Array([0xff, 0xff, 0xff]))).refused).toBe(
      "role-viewer",
    );
    const nothing = Y.encodeStateAsUpdate(viewer, Y.encodeStateVector(hub.ydoc));
    const out = hub.handleFrame(2, updateFrame(nothing, SYNC_MESSAGE.step2));
    expect(out.refused).toBeUndefined();
    expect(out.send).toEqual([]);
    const content = type(viewer, 0, "z");
    expect(hub.handleFrame(2, updateFrame(content, SYNC_MESSAGE.step2)).refused).toBe(
      "role-viewer",
    );
    expect(hub.text()).toBe(FILE);
    expect(hub.handleFrame(2, updateFrame(content)).refused).toBe("rate-limited");
    hub.endRateWindow();
    hub.setRole(2, "editor");
    expect(hub.handleFrame(2, updateFrame(content)).refused).toBeUndefined();
    expect(hub.text()).toBe(FILE.replace("line1", "zline1"));
  });

  it("a step 2 whose deletions the hub has adds nothing; a new deletion is refused", () => {
    const hub = open();
    const owner = join(hub, 3, "owner");
    const before = Y.encodeStateVector(owner);
    owner.transact(() => bodyOf(owner).delete(0, 6), ORIGIN.local);
    expect(
      hub.handleFrame(3, updateFrame(Y.encodeStateAsUpdate(owner, before))).refused,
    ).toBeUndefined();
    const viewer = join(hub, 2, "viewer");
    const answer = Y.encodeStateAsUpdate(viewer, Y.encodeStateVector(hub.ydoc));
    expect(hub.handleFrame(2, updateFrame(answer, SYNC_MESSAGE.step2)).refused).toBeUndefined();
    const sv = Y.encodeStateVector(viewer);
    viewer.transact(() => bodyOf(viewer).delete(0, 1), ORIGIN.local);
    const forged = Y.encodeStateAsUpdate(viewer, sv);
    expect(hub.handleFrame(2, updateFrame(forged, SYNC_MESSAGE.step2)).refused).toBe("role-viewer");
    expect(hub.text()).toBe(FILE.replace("line1\n", ""));
  });
});

describe("request limits and blocked editors", () => {
  const awareness = (client: number, clock: number): Uint8Array => {
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, 1);
    encoding.writeVarUint(e, client);
    encoding.writeVarUint(e, clock);
    encoding.writeVarString(e, JSON.stringify({ user: {} }));
    return encoding.toUint8Array(e);
  };
  const step1 = (): Uint8Array =>
    encodeFrame({ kind: "y", noteId: ID, type: SYNC_MESSAGE.step1, payload: new Uint8Array([0]) });

  it("counts step 1 in the request window; awareness does not use it", () => {
    const hub = open(FILE, { limits: { maxRequestsPerWindow: 2 } });
    join(hub, 2);
    expect(hub.handleFrame(2, step1()).refused).toBeUndefined();
    for (let clock = 1; clock <= 10; clock++) {
      expect(hub.handleAwareness(2, awareness(102, clock)).refused).toBeUndefined();
    }
    expect(hub.handleFrame(2, step1()).refused).toBeUndefined();
    expect(hub.handleFrame(2, step1()).refused).toBe("rate-limited");
    hub.endRateWindow();
    expect(hub.handleFrame(2, step1()).refused).toBeUndefined();
  });

  it("drops awareness over its own window limit without a refusal", () => {
    const hub = open(FILE, { limits: { maxAwarenessPerWindow: 2 } });
    join(hub, 2);
    join(hub, 3);
    expect(hub.handleAwareness(2, awareness(102, 1)).send).toHaveLength(1);
    expect(hub.handleAwareness(2, awareness(102, 2)).send).toHaveLength(1);
    const over = hub.handleAwareness(2, awareness(102, 3));
    expect(over.refused).toBeUndefined();
    expect(over.send).toEqual([]);
    hub.endRateWindow();
    expect(hub.handleAwareness(2, awareness(102, 4)).send).toHaveLength(1);
  });

  it("does not rate limit a trusted connection", () => {
    const hub = open(FILE, { limits: { maxRequestsPerWindow: 1, maxUpdatesPerWindow: 1 } });
    hub.connect(2, { deviceId: "d2", name: "Two" }, "owner", true);
    hub.handleFrame(2, subscribeFrame());
    for (let i = 0; i < 3; i++) expect(hub.handleFrame(2, step1()).refused).toBeUndefined();
  });

  it("holds at most two awareness states per connection", () => {
    const hub = open();
    join(hub, 2);
    expect(hub.handleAwareness(2, awareness(102, 1)).refused).toBeUndefined();
    expect(hub.handleAwareness(2, awareness(103, 1)).refused).toBeUndefined();
    expect(hub.handleAwareness(2, awareness(104, 1)).refused).toBe("too-large");
    expect(hub.handleAwareness(2, awareness(102, 2)).refused).toBeUndefined();
  });

  it("a block takes the editor turn from a non-owner", () => {
    const hub = open();
    join(hub, 2);
    join(hub, 3, "owner");
    hub.setMode("exclusive");
    hub.takeoverRequest(2, "r");
    hub.takeoverAnswer(3, "r", true);
    expect(hub.currentEditor()).toBe(2);
    hub.setBlocked(true);
    expect(hub.currentEditor()).toBe(3);
  });
});
