import { describe, expect, it, vi } from "vitest";
import { StorageError } from "@postapad/core";
import {
  RpcFailure,
  type HostEvents,
  type Permission,
  type PluginManifest,
} from "@postapad/plugin-api";
import { Broker, vaultRevision, type BrokerDeps, type VaultSource } from "./broker";
import { NetGateError } from "../net/plugin-net-frame";
import { memoryPluginDb } from "./idb";
import { KeyedCalls } from "./keyed";
import { UserOrigins } from "./user-origins";
import { PluginStorage } from "./storage";

const A = "01JF8Z6Q3W5X7Y9A1B2C3D4E5A";
const B = "01JF8Z6Q3W5X7Y9A1B2C3D4E5B";

const note = (id: string, body: string, extra = ""): string =>
  `---\nid: ${id}\n${extra}---\n${body}`;

/** An in-memory vault: text and a counter revision per note, with the write path `writeBack` uses. */
function makeVault(initial: Record<string, string>) {
  const notes = new Map(Object.entries(initial).map(([id, text]) => [id, { text, rev: 1 }]));
  const groups: string[] = [];
  const listeners = new Set<() => void>();
  const fire = () => listeners.forEach((fn) => fn());
  const source: VaultSource = {
    list: () => [...notes].map(([id, n]) => ({ id, group: "", rev: String(n.rev) })),
    getText: (id) => {
      const n = notes.get(id);
      if (!n) return Promise.reject(new StorageError("not-found", id));
      return Promise.resolve({ text: n.text, rev: String(n.rev) });
    },
    labelNames: () => ["todo", "done"],
    groups: () => Promise.resolve(["", "Empty", "Empty/Inner", ...groups]),
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const write = {
    getText: (id: string) => source.getText(id),
    saveText: (id: string, text: string, expected: string) => {
      const n = notes.get(id);
      if (!n) return Promise.reject(new StorageError("not-found", id));
      if (String(n.rev) !== expected) return Promise.reject(new StorageError("conflict", id));
      n.text = text;
      n.rev++;
      fire();
      return Promise.resolve(String(n.rev));
    },
  };
  return {
    notes,
    groups,
    source,
    write,
    /** Another writer changes a note behind the plugin's back. */
    edit: (id: string, text: string) => {
      const n = notes.get(id)!;
      n.text = text;
      n.rev++;
      fire();
    },
  };
}

let idSeq = 0;

function setup(
  initial: Record<string, string>,
  perms: Permission[] = ["notes.read", "notes.read.text", "items.write", "storage", "net"],
  extra: Partial<BrokerDeps> = {},
  net: string[] = [],
) {
  const vault = makeVault(initial);
  const timers: (() => void)[] = [];
  const db = memoryPluginDb();
  const opened: { id: string; line: number | null }[] = [];
  const deps: BrokerDeps = {
    vault: vault.source,
    write: vault.write,
    stamp: () => null,
    storage: new PluginStorage(db.data),
    createNotes: () => Promise.resolve({ group: "g", ids: [] }),
    createNotesIn: (_p, r) => Promise.resolve({ group: r.group, ids: [...r.ids] }),
    newId: () => `01TESTID${String(++idSeq).padStart(18, "0")}`,
    keyed: new KeyedCalls(db.data),
    userOrigins: new UserOrigins(db.data),
    confirmOrigin: () => Promise.resolve(true),
    openNote: (id, line) => {
      opened.push({ id, line });
    },
    setTimer: (fn) => {
      timers.push(fn);
      return () => undefined;
    },
    ...extra,
  };
  const manifest = {
    id: "test-plugin",
    name: { en: "T" },
    permissions: perms,
    net,
  } as unknown as PluginManifest;
  const broker = new Broker(deps);
  const session = broker.session({ manifest, permissions: new Set(perms), net: new Set(net) });
  const events: { event: string; data: unknown }[] = [];
  session.attach((event: string, data: unknown) => {
    events.push({ event, data });
    return true;
  });
  return { vault, session, events, opened, timers, deps };
}

const TASKS = note(A, "# Tasks\n\n- [ ] one [todo]\n- [x] two\n");

describe("vaultRevision", () => {
  it("changes with a note rev or the label set, not with order", () => {
    const a = vaultRevision(
      [
        { id: "1", rev: "a" },
        { id: "2", rev: "b" },
      ],
      ["x"],
    );
    expect(
      vaultRevision(
        [
          { id: "2", rev: "b" },
          { id: "1", rev: "a" },
        ],
        ["x"],
      ),
    ).toBe(a);
    expect(
      vaultRevision(
        [
          { id: "1", rev: "a" },
          { id: "2", rev: "c" },
        ],
        ["x"],
      ),
    ).not.toBe(a);
    expect(
      vaultRevision(
        [
          { id: "1", rev: "a" },
          { id: "2", rev: "b" },
        ],
        ["y"],
      ),
    ).not.toBe(a);
  });
});

describe("notes.snapshot", () => {
  it("pages through one pinned revision and ends with a null cursor", async () => {
    const { session, vault } = setup({ [A]: TASKS, [B]: note(B, "# Other\n") });
    const first = (await session.handle("notes.snapshot", { limit: 1 })) as {
      rev: string;
      notes: { id: string }[];
      items: { fp: string; noteId: string; line: number }[];
      cursor: string | null;
    };
    expect(first.notes).toHaveLength(1);
    expect(first.cursor).not.toBeNull();
    vault.edit(B, note(B, "# Other changed\n")); // the vault moves on while the plugin pages
    const second = (await session.handle("notes.snapshot", {
      cursor: first.cursor!,
      limit: 1,
    })) as typeof first;
    expect(second.rev).toBe(first.rev);
    expect(second.cursor).toBeNull();
    expect(second.notes.map((n) => n.id).sort()).not.toEqual(first.notes.map((n) => n.id));
    const tasks = [...first.items, ...second.items].filter((i) => i.noteId === A);
    expect(tasks).toHaveLength(2);
    expect(tasks[0]!.line).toBe(2); // body line (the frontmatter is not counted)
  });

  it("answers not-found for a cursor that was never issued", async () => {
    const { session } = setup({ [A]: TASKS });
    await expect(session.handle("notes.snapshot", { cursor: "0:zz" })).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("cuts a page that would not fit in one message", async () => {
    const big = Object.fromEntries(
      Array.from({ length: 3 }, (_, i) => {
        const id = `01JF8Z6Q3W5X7Y9A1B2C3D4E${String(i).padStart(2, "0")}`;
        const body = Array.from(
          { length: 6000 },
          (_, k) => `- [ ] task ${String(k)} ${"x".repeat(80)}`,
        ).join("\n");
        return [id, note(id, body)];
      }),
    );
    const { session } = setup(big);
    const page = (await session.handle("notes.snapshot", {})) as {
      notes: unknown[];
      cursor: string | null;
    };
    expect(page.notes.length).toBeLessThan(3);
    expect(page.cursor).not.toBeNull();
  });
});

describe("empty groups", () => {
  it("are in every page of the snapshot and change its revision", async () => {
    const { session, vault } = setup({ [A]: TASKS });
    const first = (await session.handle("notes.snapshot", {})) as {
      rev: string;
      emptyGroups: string[];
    };
    expect(first.emptyGroups).toEqual(["Empty", "Empty/Inner"]);
    vault.groups.push("Later");
    const second = (await session.handle("notes.snapshot", {})) as {
      rev: string;
      emptyGroups: string[];
    };
    expect(second.emptyGroups).toEqual(["Empty", "Empty/Inner", "Later"]);
    expect(second.rev).not.toBe(first.rev);
  });
});

describe("notes.subscribe", () => {
  it("sends a delta after a change, once per burst", async () => {
    const { session, vault, events, timers } = setup({ [A]: TASKS, [B]: note(B, "# Other\n") });
    const { rev } = (await session.handle("notes.subscribe", {})) as { rev: string };
    vault.edit(B, note(B, "# Other\n\n- [ ] new\n"));
    vault.edit(B, note(B, "# Other\n\n- [ ] new\n- [ ] newer\n"));
    expect(timers).toHaveLength(1); // coalesced
    timers.shift()!();
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const delta = events[0]!.data as HostEvents["notes.changed"];
    expect(events[0]!.event).toBe("notes.changed");
    expect(delta.fromRev).toBe(rev);
    expect(delta.notes.map((n) => n.id)).toEqual([B]);
    expect(delta.items).toHaveLength(2);
  });

  it("stops after unsubscribe and after dispose", async () => {
    const { session, vault, events, timers } = setup({ [A]: TASKS });
    await session.handle("notes.subscribe", {});
    await session.handle("notes.unsubscribe", {});
    vault.edit(A, note(A, "# Tasks changed\n"));
    expect(timers).toHaveLength(0);
    await session.handle("notes.subscribe", {});
    session.dispose();
    vault.edit(A, note(A, "# Again\n"));
    expect(timers).toHaveLength(0);
    expect(events).toHaveLength(0);
  });
});

describe("items.apply", () => {
  const snapshotOf = async (session: ReturnType<typeof setup>["session"]) =>
    (await session.handle("notes.snapshot", {})) as {
      notes: { id: string; rev: string }[];
      items: { fp: string; noteId: string; kind: string; checked?: boolean }[];
    };

  it("toggles a checkbox through the guarded write and returns the new rev", async () => {
    const { session, vault } = setup({ [A]: TASKS });
    const snap = await snapshotOf(session);
    const one = snap.items.find((i) => i.kind === "checkbox" && i.checked === false)!;
    const r = await session.handle("items.apply", {
      noteId: A,
      noteRev: snap.notes[0]!.rev,
      ops: [{ op: "toggle", fp: one.fp }],
    });
    expect(r).toEqual({ status: "ok", rev: "2" });
    expect(vault.notes.get(A)!.text).toContain("- [x] one");
    expect(vault.notes.get(A)!.text).toContain("- [x] two");
  });

  it("answers conflict when the note moved on since the snapshot, and writes nothing", async () => {
    const { session, vault } = setup({ [A]: TASKS });
    const snap = await snapshotOf(session);
    vault.edit(A, TASKS + "\nmore\n");
    const before = vault.notes.get(A)!.text;
    const r = await session.handle("items.apply", {
      noteId: A,
      noteRev: snap.notes[0]!.rev,
      ops: [{ op: "toggle", fp: snap.items[0]!.fp }],
    });
    expect(r).toMatchObject({ status: "conflict" });
    expect(vault.notes.get(A)!.text).toBe(before);
  });

  it("answers stale when the line changed, even at the current rev", async () => {
    const { session, vault } = setup({ [A]: TASKS });
    const snap = await snapshotOf(session);
    const fp = snap.items.find((i) => i.kind === "checkbox")!.fp;
    vault.edit(A, TASKS.replace("one [todo]", "ONE [todo]"));
    const rev = String(vault.notes.get(A)!.rev);
    const r = await session.handle("items.apply", {
      noteId: A,
      noteRev: rev,
      ops: [{ op: "toggle", fp }],
    });
    expect(r).toMatchObject({ status: "stale" });
  });

  it("is all or nothing, and reports an unknown note as failed", async () => {
    const { session, vault } = setup({ [A]: TASKS });
    const snap = await snapshotOf(session);
    const before = vault.notes.get(A)!.text;
    const r = await session.handle("items.apply", {
      noteId: A,
      noteRev: snap.notes[0]!.rev,
      ops: [
        { op: "toggle", fp: snap.items[0]!.fp },
        { op: "toggle", fp: "does-not-exist" },
      ],
    });
    expect(r).toMatchObject({ status: "stale" });
    expect(vault.notes.get(A)!.text).toBe(before);
    expect(
      await session.handle("items.apply", {
        noteId: B,
        noteRev: "1",
        ops: [{ op: "toggle", fp: "x" }],
      }),
    ).toMatchObject({ status: "failed" });
  });

  it("reports each outcome to the pane", async () => {
    const onWrite = vi.fn();
    const { session } = setup({ [A]: TASKS }, undefined, { onWrite });
    const snap = await snapshotOf(session);
    await session.handle("items.apply", {
      noteId: A,
      noteRev: snap.notes[0]!.rev,
      ops: [{ op: "toggle", fp: snap.items[0]!.fp }],
    });
    expect(onWrite).toHaveBeenCalledWith(expect.anything(), "ok");
  });
});

describe("other methods", () => {
  it("getText returns the text and rev, and not-found for an unknown note", async () => {
    const { session } = setup({ [A]: TASKS });
    expect(await session.handle("notes.getText", { id: A.toLowerCase() })).toMatchObject({
      id: A,
      rev: "1",
      text: TASKS,
    });
    await expect(session.handle("notes.getText", { id: B })).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("storage goes to the plugin's own namespace", async () => {
    const { session, deps } = setup({ [A]: TASKS });
    await session.handle("storage.set", { key: "board", value: { cols: 3 } });
    expect(await session.handle("storage.get", { key: "board" })).toEqual({ value: { cols: 3 } });
    expect(await session.handle("storage.list", { prefix: "b" })).toEqual({ keys: ["board"] });
    expect(await deps.storage.get("someone-else", "board")).toBeNull();
    await session.handle("storage.delete", { key: "board" });
    expect(await session.handle("storage.get", { key: "board" })).toEqual({ value: null });
  });

  it("ui.openNote passes the body line of the item and nothing for an unknown fingerprint", async () => {
    const { session, opened } = setup({ [A]: TASKS });
    const snap = (await session.handle("notes.snapshot", {})) as {
      items: { fp: string; line: number }[];
    };
    await session.handle("ui.openNote", { id: A, fp: snap.items[1]!.fp });
    await session.handle("ui.openNote", { id: A, fp: "gone" });
    await session.handle("ui.openNote", { id: A });
    expect(opened).toEqual([
      { id: A, line: snap.items[1]!.line },
      { id: A, line: null },
      { id: A, line: null },
    ]);
    await expect(session.handle("ui.openNote", { id: B })).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("editor.subscribe forwards typing and note changes", async () => {
    let push: (s: { typing: boolean; noteId: string | null }) => void = () => undefined;
    const { session, events } = setup({ [A]: TASKS }, ["editor.activity"], {
      editor: {
        state: () => ({ typing: false, noteId: A }),
        subscribe: (fn) => {
          push = fn;
          return () => undefined;
        },
      },
    });
    expect(await session.handle("editor.subscribe", {})).toEqual({ typing: false, noteId: A });
    push({ typing: true, noteId: A });
    push({ typing: true, noteId: B });
    expect(events).toEqual([
      { event: "editor.activity", data: { typing: true } },
      { event: "editor.note", data: { noteId: B } },
    ]);
  });

  it("ai and ledger answer unavailable when the app has none", async () => {
    const { session } = setup({ [A]: TASKS });
    await expect(session.handle("ai.submit", { prompt: "x", noteIds: [] })).rejects.toBeInstanceOf(
      RpcFailure,
    );
    expect(await session.handle("ledger.head", {})).toEqual({ head: null });
    await expect(
      session.handle("ledger.anchor", { seq: 1, hash: "h", kind: "k", proof: "p" }),
    ).rejects.toMatchObject({ code: "unavailable" });
  });
});

describe("ledger", () => {
  const anchor = { seq: 2, hash: "h", kind: "k", proof: "p" };

  it("answers the head the app reports", async () => {
    const { session } = setup({ [A]: TASKS }, undefined, {
      ledger: { head: () => Promise.resolve({ seq: 3, hash: "h3" }) },
    });
    expect(await session.handle("ledger.head", {})).toEqual({ head: { seq: 3, hash: "h3" } });
  });

  it("answers a null head while the ledger is off", async () => {
    const { session } = setup({ [A]: TASKS }, undefined, {
      ledger: { head: () => Promise.resolve(null) },
    });
    expect(await session.handle("ledger.head", {})).toEqual({ head: null });
  });

  it("refuses an anchor when the app can read the head but not record anchors", async () => {
    const { session } = setup({ [A]: TASKS }, undefined, {
      ledger: { head: () => Promise.resolve({ seq: 3, hash: "h3" }) },
    });
    await expect(session.handle("ledger.anchor", anchor)).rejects.toMatchObject({
      code: "unavailable",
    });
  });
});

describe("snapshot keys", () => {
  it("lists a custom frontmatter key in the note summary", async () => {
    const text = `---
id: ${A}
status: doing
---
# T
`;
    const { session } = setup({ [A]: text });
    const page = (await session.handle("notes.snapshot", {})) as { notes: { keys: unknown }[] };
    expect(page.notes[0]!.keys).toEqual({ status: "doing" });
  });
});

describe("net.fetch", () => {
  const response = (body: string, init: ResponseInit = {}, url = "https://a.example/x") => {
    const r = new Response(body, init);
    Object.defineProperty(r, "url", { value: url });
    return r;
  };

  it("refuses an origin that is not granted", async () => {
    const { session } = setup(
      { [A]: TASKS },
      ["net"],
      { fetch: () => Promise.resolve(response("")) },
      ["https://a.example"],
    );
    await expect(
      session.handle("net.fetch", { url: "https://evil.example/x" }),
    ).rejects.toMatchObject({
      code: "permission",
    });
  });

  it("answers with the failure the network gate names", async () => {
    const { session } = setup(
      { [A]: TASKS },
      ["net"],
      { fetch: () => Promise.reject(new NetGateError("unavailable", "x")) },
      ["https://a.example"],
    );
    await expect(session.handle("net.fetch", { url: "https://a.example/x" })).rejects.toMatchObject(
      {
        code: "unavailable",
      },
    );
  });

  it("fetches without credentials and returns status, headers and bytes", async () => {
    const fetch = vi.fn(() =>
      Promise.resolve(
        response("hello", { status: 201, headers: { "x-a": "b", "set-cookie": "s=1" } }),
      ),
    );
    const { session } = setup({ [A]: TASKS }, ["net"], { fetch }, ["https://a.example"]);
    const r = (await session.handle("net.fetch", {
      url: "https://a.example/x",
      method: "POST",
      body: "q",
    })) as {
      status: number;
      headers: Record<string, string>;
      body: Uint8Array;
    };
    expect(r.status).toBe(201);
    expect(new TextDecoder().decode(r.body)).toBe("hello");
    expect(r.headers["x-a"]).toBe("b");
    expect(r.headers["set-cookie"]).toBeUndefined();
    expect((fetch.mock.calls[0] as unknown[])[1]).toMatchObject({
      credentials: "omit",
      method: "POST",
      redirect: "error", // never followed: the target of a hop cannot be checked before the request goes out
    });
  });

  it("refuses a redirect to another origin and a response that is too large", async () => {
    const { session } = setup(
      { [A]: TASKS },
      ["net"],
      { fetch: () => Promise.resolve(response("x", {}, "https://b.example/y")) },
      ["https://a.example"],
    );
    await expect(session.handle("net.fetch", { url: "https://a.example/x" })).rejects.toMatchObject(
      { code: "failed" },
    );
    const big = setup(
      { [A]: TASKS },
      ["net"],
      { fetch: () => Promise.reject(new NetGateError("too-large", "x")) },
      ["https://a.example"],
    );
    await expect(
      big.session.handle("net.fetch", { url: "https://a.example/x" }),
    ).rejects.toMatchObject({
      code: "too-large",
    });
  });
});
