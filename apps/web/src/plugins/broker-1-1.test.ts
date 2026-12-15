// Plugin API 1.1 in the broker: notes.append, notes.create with a target group, idempotency keys, device storage and
// net.socket.
import { describe, expect, it, vi } from "vitest";
import { StorageError } from "@postapad/core";
import {
  appendBodyLength,
  appendToText,
  RpcFailure,
  type Permission,
  type PluginManifest,
} from "@postapad/plugin-api";
import { Broker, type BrokerDeps, type SocketLike, type VaultSource } from "./broker";
import { memoryPluginDb } from "./idb";
import { NetGateError } from "../net/plugin-net-frame";
import { KeyedCalls } from "./keyed";
import { UserOrigins } from "./user-origins";
import { PluginStorage } from "./storage";

const A = "01JF8Z6Q3W5X7Y9A1B2C3D4E5A";
const ORIGIN = "https://hub.example.com";

function makeVault(initial: Record<string, string>) {
  const notes = new Map(Object.entries(initial).map(([id, text]) => [id, { text, rev: 1 }]));
  const source: VaultSource = {
    list: () => [...notes].map(([id, n]) => ({ id, group: "", rev: String(n.rev) })),
    getText: (id) => {
      const n = notes.get(id);
      if (!n) return Promise.reject(new StorageError("not-found", id));
      return Promise.resolve({ text: n.text, rev: String(n.rev) });
    },
    labelNames: () => [],
    subscribe: () => () => undefined,
  };
  let saves = 0;
  const write = {
    getText: (id: string) => source.getText(id),
    saveText: (id: string, text: string, expected: string) => {
      const n = notes.get(id);
      if (!n) return Promise.reject(new StorageError("not-found", id));
      if (String(n.rev) !== expected) return Promise.reject(new StorageError("conflict", id));
      n.text = text;
      n.rev++;
      saves++;
      return Promise.resolve(String(n.rev));
    },
  };
  return { notes, source, write, saves: () => saves };
}

class FakeSocket implements SocketLike {
  protocol = "";
  binaryType = "blob";
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: (string | Uint8Array)[] = [];
  closedWith: number | null = null;
  constructor(readonly url: string) {}
  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }
  close(code = 1000): void {
    // A browser throws for any other code (InvalidAccessError); so does this socket.
    if (code !== 1000 && !(code >= 3000 && code <= 4999))
      throw new Error(`InvalidAccessError ${String(code)}`);
    this.closedWith = code;
  }
}

function setup(
  initial: Record<string, string>,
  perms: Permission[] = ["notes.read", "notes.append", "notes.create", "storage", "net"],
  extra: Partial<BrokerDeps> = {},
) {
  const vault = makeVault(initial);
  const db = memoryPluginDb();
  const sockets: FakeSocket[] = [];
  const created: unknown[] = [];
  const deps: BrokerDeps = {
    vault: vault.source,
    write: vault.write,
    stamp: () => null,
    storage: new PluginStorage(db.data),
    createNotes: () => Promise.resolve({ group: "g", ids: [] }),
    createNotesIn: (_p, r) => {
      created.push(r);
      for (const id of r.ids) vault.notes.set(id, { text: "new", rev: 1 });
      return Promise.resolve({ group: r.group, ids: [...r.ids] });
    },
    newId: (() => {
      let n = 0;
      return () => `01TESTID${String(++n).padStart(18, "0")}`;
    })(),
    keyed: new KeyedCalls(db.data),
    userOrigins: new UserOrigins(db.data),
    confirmOrigin: () => Promise.resolve(true),
    openNote: () => undefined,
    openSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    yieldTask: () => Promise.resolve(),
    ...extra,
  };
  const manifest = {
    id: "inbox-plugin",
    name: { en: "T" },
    permissions: perms,
    net: [ORIGIN],
    netUser: [{ id: "host", label: "Inbox host" }],
  } as unknown as PluginManifest;
  const broker = new Broker(deps);
  const net = new Set([ORIGIN, "http://localhost:9000"]);
  const session = broker.session({ manifest, permissions: new Set(perms), net });
  const events: { event: string; data: unknown }[] = [];
  session.attach((event: string, data: unknown) => {
    events.push({ event, data });
    return true;
  });
  return { vault, session, broker, events, sockets, created, deps, db, manifest };
}

const note = (body: string, eol = "\n"): string => ["---", `id: ${A}`, "---", body].join(eol);

describe("notes.append", () => {
  it.each([
    ["Korean", note("메모\n"), "안녕하세요"],
    ["CRLF", note("one\r\n", "\r\n"), "a\nb"],
    ["--- in the block", note("last paragraph"), "---\nnext"],
    ["no final line break", note("tail"), "x"],
  ])("appends one block after the note unchanged (%s)", async (_n, old, text) => {
    const { session, vault } = setup({ [A]: old });
    const r = (await session.handle("notes.append", { noteId: A, text })) as { status: string };
    expect(r.status).toBe("ok");
    const now = vault.notes.get(A)!.text;
    expect(now.startsWith(old)).toBe(true);
    expect(now).toBe(appendToText(old, text));
    expect(vault.saves()).toBe(1);
  });

  it("answers not-found for a note it does not know", async () => {
    const { session } = setup({});
    await expect(session.handle("notes.append", { noteId: A, text: "x" })).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("writes once for one key and gives the first result again", async () => {
    const { session, vault } = setup({ [A]: note("a\n") });
    const p = { noteId: A, text: "once", key: "inbox:1" };
    const first = (await session.handle("notes.append", p)) as { status: string; rev: string };
    const again = (await session.handle("notes.append", p)) as { repeated?: boolean; rev: string };
    expect(again).toMatchObject({ status: "ok", rev: first.rev, repeated: true });
    expect(vault.saves()).toBe(1);
    expect(vault.notes.get(A)!.text.match(/once/g)).toHaveLength(1);
  });

  it("finishes a call that crashed after writing without writing twice", async () => {
    const { session, vault, db } = setup({ [A]: note("a\n") });
    // The first call dies after the write: the key stays pending.
    const keyed = new KeyedCalls(db.data);
    await expect(
      keyed.run("inbox-plugin", "k1", {
        begin: () => ({
          before: appendBodyLength(vault.notes.get(A)!.text),
          tail: appendToText(vault.notes.get(A)!.text, "x").slice(vault.notes.get(A)!.text.length),
        }),
        write: () => {
          vault.notes.get(A)!.text = appendToText(vault.notes.get(A)!.text, "x");
          return Promise.reject(new Error("crash"));
        },
        recover: () => Promise.resolve(null),
      }),
    ).rejects.toThrow("crash");
    const r = (await session.handle("notes.append", { noteId: A, text: "x", key: "k1" })) as {
      repeated?: boolean;
    };
    expect(r.repeated).toBe(true);
    expect(vault.notes.get(A)!.text.match(/\nx\n/g)).toHaveLength(1);
  });

  it("treats the block as body text when the frontmatter was never closed, and recovers its own write once", async () => {
    const old = `---\nid: ${A}\ntitle: never closed\n`;
    const { session, vault, db } = setup({ [A]: old });
    const add = "intro\n---\nmore";
    const keyed = new KeyedCalls(db.data);
    // The first call dies after the write: the key stays pending.
    await expect(
      keyed.run("inbox-plugin", "k3", {
        begin: () => ({
          before: appendBodyLength(old),
          tail: appendToText(old, add).slice(old.length),
        }),
        write: () => {
          vault.notes.get(A)!.text = appendToText(old, add);
          return Promise.reject(new Error("crash"));
        },
        recover: () => Promise.resolve(null),
      }),
    ).rejects.toThrow("crash");
    const written = vault.notes.get(A)!.text;
    const r = (await session.handle("notes.append", { noteId: A, text: add, key: "k3" })) as {
      repeated?: boolean;
    };
    expect(r.repeated).toBe(true);
    expect(vault.notes.get(A)!.text).toBe(written);
    expect(vault.saves()).toBe(0);
  });

  it("writes once for one key when the note has unclosed frontmatter and the block has a --- line", async () => {
    const old = `---\nid: ${A}\nopen\n`;
    const { session, vault } = setup({ [A]: old });
    const p = { noteId: A, text: "a\n---\nb", key: "k4" };
    const first = (await session.handle("notes.append", p)) as { status: string };
    const again = (await session.handle("notes.append", p)) as { repeated?: boolean };
    expect(first.status).toBe("ok");
    expect(again.repeated).toBe(true);
    expect(vault.notes.get(A)!.text).toBe(appendToText(old, p.text));
    expect(vault.saves()).toBe(1);
  });

  it("writes again with the same key after a refusal", async () => {
    const { session, vault } = setup({ [A]: note("a\n") });
    vault.write.saveText = () => Promise.reject(new StorageError("read-only", "ro"));
    const first = await session.handle("notes.append", { noteId: A, text: "x", key: "k2" });
    expect(first).toEqual({ status: "read-only" });
    vault.write.saveText = (id, text) => {
      const n = vault.notes.get(id)!;
      n.text = text;
      n.rev++;
      return Promise.resolve(String(n.rev));
    };
    const second = (await session.handle("notes.append", { noteId: A, text: "x", key: "k2" })) as {
      status: string;
      repeated?: boolean;
    };
    expect(second.status).toBe("ok");
    expect(second.repeated).toBeUndefined();
  });

  it("appends through the open editor when it holds the note", async () => {
    const seen: string[] = [];
    const { session, vault } = setup({ [A]: note("a\n") }, undefined, {
      appendInEditor: (id, add) => {
        seen.push(add(vault.notes.get(id)!.text));
        return Promise.resolve({ status: "ok", rev: "7" });
      },
    });
    const r = await session.handle("notes.append", { noteId: A, text: "ed" });
    expect(r).toEqual({ status: "ok", rev: "7" });
    expect(seen[0]).toContain("\n\ned\n");
    expect(vault.saves()).toBe(0);
  });
});

describe("notes.create with a target group", () => {
  const notes = [{ title: "T", body: "---\nnot frontmatter\n---\nx" }];

  it("passes the group, the body and fixed ids; a repeat returns the first result", async () => {
    const { session, created } = setup({});
    const p = { notes, group: "Inbox", key: "inbox:9" };
    const first = (await session.handle("notes.create", p)) as { ids: string[] };
    const again = (await session.handle("notes.create", p)) as {
      ids: string[];
      repeated?: boolean;
    };
    expect(again).toEqual({ group: "Inbox", ids: first.ids, repeated: true });
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ group: "Inbox", createGroup: false, notes });
  });

  it("finds notes a crashed call wrote and does not write them again", async () => {
    const { session, created, vault, db } = setup({});
    const keyed = new KeyedCalls(db.data);
    await expect(
      keyed.run("inbox-plugin", "k3", {
        begin: () => ({ ids: ["01TESTCRASH0000000000000A"] }),
        write: () => {
          vault.notes.set("01TESTCRASH0000000000000A", { text: "n", rev: 1 });
          return Promise.reject(new Error("crash"));
        },
        recover: () => Promise.resolve(null),
      }),
    ).rejects.toThrow("crash");
    const r = (await session.handle("notes.create", { notes, group: null, key: "k3" })) as {
      ids: string[];
      repeated?: boolean;
    };
    expect(r).toEqual({ group: null, ids: ["01TESTCRASH0000000000000A"], repeated: true });
    expect(created).toHaveLength(0);
  });

  it("passes declined and not-found on and leaves the key free", async () => {
    let answer: RpcFailure | null = new RpcFailure("declined", "no");
    const { session } = setup({}, undefined, {
      createNotesIn: (_p, r) =>
        answer ? Promise.reject(answer) : Promise.resolve({ group: r.group, ids: [...r.ids] }),
    });
    const p = { notes, group: "New", createGroup: true, key: "k4" };
    await expect(session.handle("notes.create", p)).rejects.toMatchObject({ code: "declined" });
    answer = null;
    const r = (await session.handle("notes.create", p)) as { repeated?: boolean };
    expect(r.repeated).toBeUndefined();
  });

  it("keeps the old call form", async () => {
    const { session } = setup({});
    expect(await session.handle("notes.create", { notes: [{ name: "a", text: "b" }] })).toEqual({
      group: "g",
      ids: [],
    });
  });
});

describe("device storage", () => {
  it("keeps the device scope sealed and apart from the vault scope", async () => {
    const sealed = new Map<string, string>();
    const secrets = {
      has: (n: string) => Promise.resolve(sealed.has(n)),
      get: (n: string) => Promise.resolve(sealed.get(n) ?? null),
      set: (n: string, v: string) => {
        sealed.set(n, v);
        return Promise.resolve();
      },
      remove: (n: string) => {
        sealed.delete(n);
        return Promise.resolve();
      },
    };
    const db = memoryPluginDb();
    const storage = new PluginStorage(db.data, undefined, { secrets, quota: 300 });
    const { session } = setup({}, undefined, { storage });
    await session.handle("storage.set", { key: "token", value: "vault-side" });
    await session.handle("storage.set", { key: "token", value: "device-side", scope: "device" });
    expect(await session.handle("storage.get", { key: "token" })).toEqual({ value: "vault-side" });
    expect(await session.handle("storage.get", { key: "token", scope: "device" })).toEqual({
      value: "device-side",
    });
    expect(await session.handle("storage.list", { scope: "device" })).toEqual({ keys: ["token"] });
    expect(await session.handle("storage.list", {})).toEqual({ keys: ["token"] });
    // The vault store holds no trace of the device value; the secret store holds it.
    expect(JSON.stringify(await db.data.entries())).not.toContain("device-side");
    expect([...sealed.values()].join()).toContain("device-side");
    await expect(
      session.handle("storage.set", { key: "big", value: "x".repeat(400), scope: "device" }),
    ).rejects.toMatchObject({ code: "quota" });
    expect(await storage.owners()).toEqual(["inbox-plugin"]);
    await storage.clear("inbox-plugin");
    expect(sealed.size).toBe(0);
    expect(await session.handle("storage.get", { key: "token", scope: "device" })).toEqual({
      value: null,
    });
  });

  it("answers unavailable without a device store", async () => {
    const { session } = setup({});
    await expect(
      session.handle("storage.get", { key: "k", scope: "device" }),
    ).rejects.toMatchObject({ code: "unavailable" });
  });
});

describe("net.socket", () => {
  const open = (session: ReturnType<typeof setup>["session"], url = "wss://hub.example.com/live") =>
    session.handle("net.socket.open", { url }) as Promise<{ socket: number }>;

  it("opens a socket, tells opened, relays messages in order and reports the close", async () => {
    const { session, sockets, events } = setup({});
    const { socket } = await open(session);
    const ws = sockets[0]!;
    expect(ws.url).toBe("wss://hub.example.com/live");
    expect(ws.binaryType).toBe("arraybuffer");
    ws.protocol = "v1";
    ws.onopen!();
    ws.onmessage!({ data: "one" });
    ws.onmessage!({ data: new Uint8Array([1, 2]).buffer });
    await session.handle("net.socket.send", { socket, data: "hi" });
    await new Promise((r) => setTimeout(r, 0));
    expect(ws.sent).toEqual(["hi"]);
    expect(events.map((e) => e.event)).toEqual([
      "net.socket.opened",
      "net.socket.message",
      "net.socket.message",
    ]);
    expect(events[1]!.data).toEqual({ socket, data: "one" });
    await session.handle("net.socket.close", { socket, code: 1000 });
    expect(ws.closedWith).toBe(1000);
    ws.onclose!({ code: 1000, reason: "", wasClean: true });
    expect(events.at(-1)).toEqual({
      event: "net.socket.closed",
      data: { socket, code: 1000, reason: "", clean: true },
    });
    await expect(session.handle("net.socket.send", { socket, data: "x" })).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("refuses origins that are not granted, plain ws off localhost, and inactive origins", async () => {
    const { session } = setup({});
    await expect(open(session, "wss://other.example.com/")).rejects.toMatchObject({
      code: "invalid",
    });
    await expect(open(session, "ws://hub.example.com/")).rejects.toMatchObject({ code: "invalid" });
    const inactive = setup({}, undefined, {
      openSocket: () => Promise.reject(new NetGateError("unavailable", "x")),
    });
    await expect(open(inactive.session)).rejects.toMatchObject({ code: "unavailable" });
    const none = setup({}, undefined, { openSocket: undefined });
    await expect(open(none.session)).rejects.toMatchObject({ code: "unavailable" });
    const local = setup({});
    expect((await open(local.session, "ws://localhost:9000/x")).socket).toBeGreaterThan(0);
  });

  it("allows 4 open sockets per plugin across its frames, and frees one when it closes", async () => {
    const { session, broker, sockets } = setup({});
    const other = broker.session({
      manifest: { id: "inbox-plugin", name: { en: "T" } } as unknown as PluginManifest,
      permissions: new Set<Permission>(["net"]),
      net: new Set([ORIGIN]),
    });
    other.attach(() => true);
    await open(session);
    await open(session);
    await open(other);
    await open(other);
    await expect(open(session)).rejects.toMatchObject({ code: "rate-limited" });
    sockets[0]!.onclose!({ code: 1006, reason: "", wasClean: false });
    expect((await open(session)).socket).toBeGreaterThan(0);
  });

  it("closes a socket with 1009 for a message over 1 MiB", async () => {
    const { session, sockets, events } = setup({});
    const { socket } = await open(session);
    sockets[0]!.onmessage!({ data: "x".repeat(1024 * 1024 + 1) });
    expect(sockets[0]!.closedWith).toBe(1000); // the real socket gets a code a browser accepts
    expect(events.at(-1)).toMatchObject({ data: { code: 1009 } });
    expect(events.at(-1)).toMatchObject({
      event: "net.socket.closed",
      data: { socket, code: 1009, clean: false },
    });
    // Exactly 1 MiB is fine.
    const second = await open(session);
    sockets[1]!.onmessage!({ data: "x".repeat(1024 * 1024) });
    expect(sockets[1]!.closedWith).toBeNull();
    expect(second.socket).toBeGreaterThan(socket);
  });

  it("closes a socket with 1008 when more than 256 messages wait", async () => {
    // The frame is busy: nothing drains until the test lets it.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { session, sockets, events } = setup({}, undefined, { yieldTask: () => gate });
    const { socket } = await open(session);
    const ws = sockets[0]!;
    for (let i = 0; i < 258; i++) ws.onmessage!({ data: String(i) });
    expect(ws.closedWith).toBe(1000);
    expect(events.at(-1)).toMatchObject({ data: { socket, code: 1008 } });
    release();
  });

  it("closes the sockets of a frame that goes away", async () => {
    const { session, sockets, events } = setup({});
    await open(session);
    session.dispose();
    expect(sockets[0]!.closedWith).toBe(1000);
    expect(events.at(-1)).toMatchObject({ data: { code: 1001 } });
    expect(events.at(-1)).toMatchObject({ event: "net.socket.closed" });
  });
});

describe("keyed append recovery after a frontmatter change", () => {
  // The crash came after the write, and the save also added an `updated` line.
  const crashed = async (text: string) => {
    const s = setup({ [A]: note("a\n") });
    const old = s.vault.notes.get(A)!.text;
    const keyed = new KeyedCalls(s.db.data);
    await expect(
      keyed.run("inbox-plugin", "k20", {
        begin: () => ({
          before: appendBodyLength(old),
          tail: appendToText(old, text).slice(old.length),
        }),
        write: () => {
          const written = appendToText(old, text);
          s.vault.notes.get(A)!.text = written.replace(
            `id: ${A}`,
            `id: ${A}\nupdated: 2026-12-14T10:00:00Z`,
          );
          return Promise.reject(new Error("crash"));
        },
        recover: () => Promise.resolve(null),
      }),
    ).rejects.toThrow("crash");
    return s;
  };

  it("does not write twice when the save changed the frontmatter", async () => {
    const { session, vault } = await crashed("x");
    const r = (await session.handle("notes.append", { noteId: A, text: "x", key: "k20" })) as {
      repeated?: boolean;
    };
    expect(r.repeated).toBe(true);
    expect(vault.notes.get(A)!.text.match(/\nx\n/g)).toHaveLength(1);
  });

  it("still writes an identical append when nothing was written", async () => {
    const s = setup({ [A]: note("a\nx\n") });
    const old = s.vault.notes.get(A)!.text;
    const keyed = new KeyedCalls(s.db.data);
    await expect(
      keyed.run("inbox-plugin", "k21", {
        begin: () => ({
          before: appendBodyLength(old),
          tail: appendToText(old, "x").slice(old.length),
        }),
        write: () => {
          // Only the frontmatter changed (the user touched the note), nothing was appended.
          s.vault.notes.get(A)!.text = old.replace(
            `id: ${A}`,
            `id: ${A}\nupdated: 2026-12-14T10:00:00Z`,
          );
          return Promise.reject(new Error("crash"));
        },
        recover: () => Promise.resolve(null),
      }),
    ).rejects.toThrow();
    const r = (await s.session.handle("notes.append", { noteId: A, text: "x", key: "k21" })) as {
      repeated?: boolean;
    };
    expect(r.repeated).toBeUndefined();
    expect(s.vault.notes.get(A)!.text.match(/\nx\n/g)).toHaveLength(2);
  });
});

describe("review fixes", () => {
  it("writes a repeated identical append after a crash that wrote nothing", async () => {
    const { session, vault, db } = setup({ [A]: note("a\n") });
    // An earlier message already put the same text at the end.
    await session.handle("notes.append", { noteId: A, text: "milk" });
    const old = vault.notes.get(A)!.text;
    const keyed = new KeyedCalls(db.data);
    await expect(
      keyed.run("inbox-plugin", "k9", {
        begin: () => ({
          before: appendBodyLength(old),
          tail: appendToText(old, "milk").slice(old.length),
        }),
        write: () => Promise.reject(new Error("crash before writing")),
        recover: () => Promise.resolve(null),
      }),
    ).rejects.toThrow();
    const r = (await session.handle("notes.append", { noteId: A, text: "milk", key: "k9" })) as {
      repeated?: boolean;
    };
    expect(r.repeated).toBeUndefined();
    expect(vault.notes.get(A)!.text.match(/milk/g)).toHaveLength(2);
  });

  it("records the tail it writes when the note changed after begin", async () => {
    const { session, vault, db } = setup({ [A]: note("a") });
    const deps = (session as unknown as { deps: BrokerDeps }).deps;
    const orig = deps.write.getText.bind(deps.write);
    let calls = 0;
    deps.write.getText = async (id) => {
      // The user types between begin's read and the write's read.
      if (++calls === 2) vault.notes.get(A)!.text += " typed\n";
      return orig(id);
    };
    await session.handle("notes.append", { noteId: A, text: "x", key: "k10" });
    const entries = (await db.data.entries()) as [string, { pending: { before: number } }][];
    const entry = entries.find(([k]) => k.includes("k10"))!;
    expect(entry[1]).toBeDefined();
    expect(vault.notes.get(A)!.text.endsWith("typed\n\nx\n")).toBe(true);
  });

  it("keeps a partly failed create pending and repeats it with the same ids", async () => {
    let fail = true;
    const seen: string[][] = [];
    const { session } = setup({}, undefined, {
      createNotesIn: (_p, r) => {
        seen.push([...r.ids]);
        return fail
          ? Promise.reject(new Error("some notes were not saved"))
          : Promise.resolve({ group: r.group, ids: [...r.ids] });
      },
    });
    const p = { notes: [{ title: "T", body: "b" }], group: null, key: "k11" };
    await expect(session.handle("notes.create", p)).rejects.toThrow();
    fail = false;
    const r = (await session.handle("notes.create", p)) as { ids: string[]; repeated?: boolean };
    expect(seen[1]).toEqual(seen[0]);
    expect(r.ids).toEqual(seen[0]);
    expect(r.repeated).toBeUndefined();
  });

  it("opens a socket only after the open may proceed, and holds the slot meanwhile", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const made: FakeSocket[] = [];
    const { session } = setup({}, undefined, {
      openSocket: async (url) => {
        await gate;
        const s = new FakeSocket(url);
        made.push(s);
        return s;
      },
    });
    const opens = [0, 1, 2, 3].map(() =>
      session.handle("net.socket.open", { url: "wss://hub.example.com/" }),
    );
    // Four opens wait; a fifth is over the cap although none has finished.
    await expect(
      session.handle("net.socket.open", { url: "wss://hub.example.com/" }),
    ).rejects.toMatchObject({ code: "rate-limited" });
    release();
    await Promise.all(opens);
    expect(made).toHaveLength(4);
  });

  it("closes a socket whose open finished after the frame went away", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const made: FakeSocket[] = [];
    const { session } = setup({}, undefined, {
      openSocket: async (url) => {
        await gate;
        const s = new FakeSocket(url);
        made.push(s);
        return s;
      },
    });
    const open = session.handle("net.socket.open", { url: "wss://hub.example.com/" });
    session.dispose();
    release();
    await expect(open).rejects.toMatchObject({ code: "closed" });
    expect(made[0]!.closedWith).toBe(1000);
  });

  it("refuses to write over a device record that cannot be read", async () => {
    const sealed = new Map<string, string>([["plugin-data:inbox-plugin", "{not json"]]);
    const secrets = {
      has: (n: string) => Promise.resolve(sealed.has(n)),
      get: (n: string) => Promise.resolve(sealed.get(n) ?? null),
      read: (n: string) =>
        Promise.resolve(
          sealed.has(n)
            ? ({ kind: "ok", value: sealed.get(n)! } as const)
            : ({ kind: "absent" } as const),
        ),
      set: (n: string, v: string) => {
        sealed.set(n, v);
        return Promise.resolve();
      },
      remove: (n: string) => {
        sealed.delete(n);
        return Promise.resolve();
      },
    };
    const storage = new PluginStorage(memoryPluginDb().data, undefined, { secrets });
    const { session } = setup({}, undefined, { storage });
    await expect(
      session.handle("storage.set", { key: "k", value: 1, scope: "device" }),
    ).rejects.toMatchObject({ code: "failed" });
    expect(sealed.get("plugin-data:inbox-plugin")).toBe("{not json");
    // A record the sealed store reports as unreadable is refused the same way.
    secrets.read = () => Promise.resolve({ kind: "unreadable" } as never);
    await expect(
      session.handle("storage.get", { key: "k", scope: "device" }),
    ).rejects.toMatchObject({ code: "failed" });
  });

  it("serializes a key across instances with a lock named with the app prefix", async () => {
    const names: string[] = [];
    const held = new Map<string, Promise<unknown>>();
    vi.stubGlobal("navigator", {
      locks: {
        request: async (name: string, cb: () => Promise<unknown>) => {
          names.push(name);
          const prev = held.get(name) ?? Promise.resolve();
          const run = prev.then(cb, cb);
          held.set(
            name,
            run.catch(() => undefined),
          );
          return run;
        },
      },
    });
    try {
      const db = memoryPluginDb();
      const a = new KeyedCalls(db.data, Date.now, "postapad:scope");
      const b = new KeyedCalls(db.data, Date.now, "postapad:scope");
      let writes = 0;
      const ops = {
        begin: () => ({}),
        write: () => {
          writes++;
          return Promise.resolve({ ok: true });
        },
        recover: () => Promise.resolve(null),
      };
      await Promise.all([a.run("p", "same", ops), b.run("p", "same", ops)]);
      expect(writes).toBe(1);
      expect(names.every((n) => n.startsWith("postapad:"))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("user-chosen origins", () => {
  const asked: { origin: string; replaces: string | null; label: unknown }[] = [];
  const make = (answer: () => boolean, extra: Partial<BrokerDeps> = {}) =>
    setup({}, undefined, {
      confirmOrigin: (r) => {
        asked.push({ origin: r.origin, replaces: r.replaces, label: r.slot.label });
        return Promise.resolve(answer());
      },
      ...extra,
    });
  const request = (s: ReturnType<typeof setup>["session"], origin: string, slot = "host") =>
    s.handle("net.requestOrigin", { slot, origin });

  it("refuses undeclared slots and unacceptable origins without asking", async () => {
    asked.length = 0;
    const { session } = make(() => true);
    await expect(request(session, "https://a.example.com", "other")).rejects.toMatchObject({
      code: "invalid",
    });
    for (const bad of [
      "https://a.example.com/path",
      "https://u@a.example.com",
      "https://*.example.com",
      "http://a.example.com",
      "ws://a.example.com",
      "a.example.com",
    ]) {
      await expect(request(session, bad), bad).rejects.toMatchObject({ code: "invalid" });
    }
    expect(asked).toEqual([]);
  });

  it("in a browser tab stores the origin but does not grant it until a reload", async () => {
    const fetched: string[] = [];
    const { session, deps } = make(() => true, {
      originsApplyOnReload: true,
      fetch: (url) => {
        fetched.push(url);
        return Promise.resolve(new Response("ok"));
      },
    });
    await expect(request(session, "https://inbox.example.com")).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(await deps.userOrigins.get("inbox-plugin", "host")).toBe("https://inbox.example.com");
    // Asking again for the stored origin does not widen anything either.
    await expect(request(session, "https://inbox.example.com")).rejects.toMatchObject({
      code: "unavailable",
    });
    await expect(
      session.handle("net.fetch", { url: "https://inbox.example.com/x" }),
    ).rejects.toMatchObject({ code: "permission" });
    expect(fetched).toEqual([]);
  });

  it("stores nothing when the user declines, and grants the origin when the user allows it", async () => {
    asked.length = 0;
    let yes = false;
    const fetched: string[] = [];
    const { session, deps, broker } = make(() => yes, {
      fetch: (url) => {
        fetched.push(url);
        return Promise.resolve(new Response("ok"));
      },
    });
    const call = () => request(session, "HTTPS://Inbox.Example.com".toLowerCase());
    await expect(call()).rejects.toMatchObject({ code: "declined" });
    expect(await session.handle("net.userOrigin", { slot: "host" })).toEqual({ origin: null });
    await expect(
      session.handle("net.fetch", { url: "https://inbox.example.com/x" }),
    ).rejects.toMatchObject({ code: "permission" });
    yes = true;
    // The user acts (Settings), so the plugin may ask again.
    broker.forgetDeclined("inbox-plugin", "host");
    expect(await call()).toEqual({ origin: "https://inbox.example.com" });
    expect(asked.at(-1)).toEqual({
      origin: "https://inbox.example.com",
      replaces: null,
      label: "Inbox host",
    });
    expect(await deps.userOrigins.get("inbox-plugin", "host")).toBe("https://inbox.example.com");
    expect(await session.handle("net.userOrigin", { slot: "host" })).toEqual({
      origin: "https://inbox.example.com",
    });
    await session.handle("net.fetch", { url: "https://inbox.example.com/x" });
    expect(fetched).toEqual(["https://inbox.example.com/x"]);
    // The same origin again asks nothing; a changed one asks again and replaces the old one.
    const before = asked.length;
    await call();
    expect(asked).toHaveLength(before);
    await request(session, "https://other.example.com");
    expect(asked.at(-1)).toMatchObject({ replaces: "https://inbox.example.com" });
    await expect(
      session.handle("net.fetch", { url: "https://inbox.example.com/x" }),
    ).rejects.toMatchObject({ code: "permission" });
  });

  it("answers a grant only once the network is ready for it, and ends requests to a replaced origin", async () => {
    asked.length = 0;
    const order: string[] = [];
    let release: () => void = () => undefined;
    const { session } = make(() => true, {
      netReady: (o) => {
        order.push(`ready ${o}`);
        return new Promise<void>((r) => (release = r));
      },
      netRevoked: (o) => order.push(`revoked ${o}`),
    });
    let answered = false;
    const first = request(session, "https://a.example.com").then(() => (answered = true));
    await vi.waitFor(() => expect(order).toEqual(["ready https://a.example.com"]));
    expect(answered).toBe(false);
    release();
    await first;
    const second = request(session, "https://b.example.com").then(() => undefined);
    await vi.waitFor(() => expect(order.at(-1)).toBe("ready https://b.example.com"));
    release();
    await second;
    expect(order).toContain("revoked https://a.example.com");
  });

  it("grants an origin that is stored already (another tab) and waits for the network", async () => {
    asked.length = 0;
    const ready: string[] = [];
    const { session, deps } = make(() => true, {
      netReady: (o) => {
        ready.push(o);
        return Promise.resolve();
      },
    });
    await deps.userOrigins.set("inbox-plugin", "host", "https://a.example.com");
    expect(await request(session, "https://a.example.com")).toEqual({
      origin: "https://a.example.com",
    });
    expect(asked).toEqual([]); // no dialog: the user chose it already
    expect(ready).toEqual(["https://a.example.com"]);
    // The plugin's own calls now reach it.
    await expect(
      session.handle("net.fetch", { url: "https://a.example.com/x" }),
    ).rejects.toMatchObject({ code: "unavailable" }); // no fetch dependency in this setup, but not "permission"
  });

  it("turns a gate failure of the readiness wait into the plugin's failure", async () => {
    const { session } = make(() => true, {
      netReady: () => Promise.reject(new NetGateError("unavailable", "frame")),
    });
    await expect(request(session, "https://a.example.com")).rejects.toMatchObject({
      code: "unavailable",
    });
  });

  it("does not ask again after a decline until the user acts", async () => {
    asked.length = 0;
    const { session, broker } = make(() => false);
    await expect(request(session, "https://a.example.com")).rejects.toMatchObject({
      code: "declined",
    });
    expect(asked).toHaveLength(1);
    await expect(request(session, "https://b.example.com")).rejects.toMatchObject({
      code: "declined",
    });
    expect(asked).toHaveLength(1);
    broker.forgetDeclined("inbox-plugin", "host");
    await expect(request(session, "https://b.example.com")).rejects.toMatchObject({
      code: "declined",
    });
    expect(asked).toHaveLength(2);
  });

  it("keeps the declines when the plugin restarts (a new session)", async () => {
    asked.length = 0;
    const { session, broker, manifest } = make(() => false);
    await expect(request(session, "https://a.example.com")).rejects.toMatchObject({
      code: "declined",
    });
    expect(asked).toHaveLength(1);
    const restarted = broker.session({
      manifest,
      permissions: new Set(["notes.read", "notes.create", "notes.append", "storage", "net"]),
      net: new Set<string>(),
    });
    await expect(request(restarted, "https://b.example.com")).rejects.toMatchObject({
      code: "declined",
    });
    expect(asked).toHaveLength(1);
  });

  it("keeps an origin that another slot still holds when one slot is revoked", async () => {
    const { session, manifest, deps, sockets } = make(() => true);
    (manifest.netUser as { id: string; label: string }[]).push({ id: "second", label: "Second" });
    await request(session, "https://inbox.example.com");
    await request(session, "https://inbox.example.com", "second");
    await session.handle("net.socket.open", { url: "wss://inbox.example.com/live" });
    // Slot "host" moves on: the origin stays for "second".
    await request(session, "https://other.example.com");
    expect(sockets[0]!.closedWith).toBeNull();
    expect(await deps.userOrigins.get("inbox-plugin", "second")).toBe("https://inbox.example.com");
    await session.handle("net.socket.open", { url: "wss://inbox.example.com/live" });
    // Once the last slot moves on, it is revoked.
    await request(session, "https://third.example.com", "second");
    expect(sockets[0]!.closedWith).toBe(1000);
  });

  it("shows a localized label", async () => {
    asked.length = 0;
    const { session, manifest } = make(() => true);
    (manifest.netUser as { id: string; label: unknown }[])[0]!.label = {
      en: "Inbox host",
      ko: "받은함 서버",
    };
    await request(session, "https://inbox.example.com");
    expect(asked[0]!.label).toEqual({ en: "Inbox host", ko: "받은함 서버" });
  });

  it("ends a fetch in flight to a revoked origin and never delivers its response", async () => {
    let finish: (r: Response) => void = () => undefined;
    let signal: AbortSignal | undefined;
    const { session, broker } = make(() => true, {
      fetch: (_url, init) => {
        signal = init.signal ?? undefined;
        return new Promise<Response>((r) => (finish = r));
      },
    });
    await request(session, "https://inbox.example.com");
    const pending = session.handle("net.fetch", { url: "https://inbox.example.com/x" });
    const settled = expect(pending).rejects.toMatchObject({ code: "permission" });
    await vi.waitFor(() => expect(signal).toBeDefined());
    broker.revokeOrigin("inbox-plugin", "https://inbox.example.com");
    expect(signal!.aborted).toBe(true);
    // Even a gate that ignored the abort and answered late delivers nothing.
    finish(new Response("late"));
    await settled;
  });

  it("closes the sockets to an origin that is revoked", async () => {
    const { session, broker, sockets, events } = make(() => true);
    await request(session, "https://inbox.example.com");
    await session.handle("net.socket.open", { url: "wss://inbox.example.com/live" });
    broker.revokeOrigin("inbox-plugin", "https://inbox.example.com");
    expect(sockets[0]!.closedWith).toBe(1000);
    expect(events.at(-1)).toMatchObject({ data: { code: 1001 } });
    // Replacing the origin closes them too.
    await session.handle("net.socket.open", { url: "wss://inbox.example.com/live" });
    await request(session, "https://other.example.com");
    expect(sockets[1]!.closedWith).toBe(1000);
  });
});
