import { describe, expect, it } from "vitest";
import {
  appendParts,
  appendBodyLength,
  appendHasFrontmatter,
  appendToText,
  appendWritten,
  checkPluginRequest,
  isIdempotencyKey,
  normalizeUserOrigin,
  socketOrigin,
  type Permission,
} from "../src/index";
import { FakeHost, startFakePlugin, type FakeSocketServer } from "../src/testing";
import { NOTE_A, NOTE_B, validManifest } from "./helpers";

const tick = () => new Promise((r) => setTimeout(r, 0));
const ORIGIN = "https://hub.example.com";

function manifest(extra: Record<string, unknown> = {}) {
  return validManifest({
    api: "1.1",
    permissions: ["notes.read", "notes.create", "notes.append", "storage", "net"],
    net: [ORIGIN, "http://localhost:8080"],
    ...extra,
  });
}

describe("append text", () => {
  const cases: [string, string, string][] = [
    ["empty note", "", "hello\n"],
    ["note with a final line break", "first\n", "first\n\nadded\n"],
    ["note without a final line break", "first", "first\n\nadded\n"],
    ["note ending with an empty line", "first\n\n", "first\n\nadded\n"],
  ];
  it.each(cases)("%s", (_name, old, expected) => {
    const text = old === "" ? "hello" : "added";
    expect(appendToText(old, text)).toBe(old + expected.slice(old.length));
    expect(appendToText(old, text)).toBe(expected);
  });

  it("never changes a byte of the existing note", () => {
    const olds = [
      "---\nid: A\n---\nbody",
      "---\r\nid: A\r\n---\r\n본문입니다\r\n",
      "---\nid: A\n---\n---\nnot frontmatter",
      "text\n---\nmore",
      "한글\n",
    ];
    for (const old of olds) {
      for (const add of ["x", "---\nfoo", "---", "한글 내용\r\n두 줄"]) {
        const out = appendToText(old, add);
        const { separator, block } = appendParts(old, add);
        expect(out.startsWith(old), old).toBe(true);
        expect(out).toBe(old + separator + block);
      }
    }
  });

  it("uses the line ending of the note and keeps a CRLF note CRLF", () => {
    const out = appendToText("---\r\nid: A\r\n---\r\nbody\r\n", "one\ntwo\rthree");
    expect(out).toBe("---\r\nid: A\r\n---\r\nbody\r\n\r\none\r\ntwo\r\nthree\r\n");
    expect(out.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
  });

  it("puts an empty line before a block that starts with ---", () => {
    expect(appendToText("last paragraph", "---\nnext")).toBe("last paragraph\n\n---\nnext\n");
  });

  it("starts a note that has only frontmatter right after it", () => {
    expect(appendToText("---\nid: A\n---\n", "hi")).toBe("---\nid: A\n---\nhi\n");
    expect(appendToText("---\nid: A\n---", "hi")).toBe("---\nid: A\n---\nhi\n");
  });

  it("keeps Korean text intact", () => {
    expect(appendToText("메모\n", "안녕하세요 \u{1F600}")).toBe("메모\n\n안녕하세요 \u{1F600}\n");
  });
});

describe("append recovery", () => {
  it("counts only the body, so a frontmatter change does not matter", () => {
    const old = "---\nid: x\n---\nbody\n";
    const next = appendToText(old, "more");
    const tail = next.slice(old.length);
    const before = appendBodyLength(old);
    expect(appendWritten(old, before, tail)).toBe(false);
    expect(appendWritten(next, before, tail)).toBe(true);
    expect(appendWritten(next.replace("id: x", "id: x\nupdated: 2026-12-14"), before, tail)).toBe(
      true,
    );
    // An earlier identical block does not count.
    const twice = appendToText(next, "more");
    expect(appendWritten(twice, appendBodyLength(next), twice.slice(next.length))).toBe(true);
    expect(
      appendWritten(next.replace("id: x", "id: x\nupdated: 1"), appendBodyLength(next), tail),
    ).toBe(false);
  });

  it("recognises its own write when the frontmatter was never closed and the block has a --- line", () => {
    const old = "---\nid: x\ntitle: open\n";
    const add = "intro\n---\nmore";
    const before = appendBodyLength(old);
    const next = appendToText(old, add);
    const tail = next.slice(old.length);
    expect(next.startsWith(old)).toBe(true);
    expect(appendWritten(old, before, tail)).toBe(false);
    expect(appendWritten(next, before, tail)).toBe(true);
  });

  it("does not take a retry's second copy for the first write (unclosed frontmatter)", () => {
    const old = "---\nid: x\nbody without a closing line\n";
    const add = "---\nblock";
    const before = appendBodyLength(old);
    const once = appendToText(old, add);
    const tail = once.slice(old.length);
    // Partial write: the first attempt landed, so the retry finds it and writes nothing more.
    expect(appendWritten(once, before, tail)).toBe(true);
    // A blind retry would have produced two copies, which is not "written once".
    const twice = once + tail;
    expect(appendWritten(twice, before, tail)).toBe(false);
  });

  it.each(["\n", "\r\n"])(
    "does not take a note that only ends like the append for a written one (eol %j)",
    (eol) => {
      const old = ["---", "id: x", "---", "abcdefgh", ""].join(eol);
      const add = ["---", "abcdefgh"].join(eol);
      const before = appendBodyLength(old);
      const had = appendHasFrontmatter(old);
      const tail = appendToText(old, add).slice(old.length);
      // The save has not happened: the note is the old one, which happens to end with the tail's text.
      expect(old.endsWith(tail)).toBe(true);
      expect(appendWritten(old, before, tail, had)).toBe(false);
      expect(appendWritten(appendToText(old, add), before, tail, had)).toBe(true);
    },
  );

  it("does not count a lone line break appended to a frontmatter-only note as written before it is", () => {
    const old = "---\nid: x\n---\n";
    const before = appendBodyLength(old);
    const had = appendHasFrontmatter(old);
    const next = appendToText(old, "\n");
    const tail = next.slice(old.length);
    expect(appendWritten(old, before, tail, had)).toBe(false);
    expect(appendWritten(next, before, tail, had)).toBe(true);
  });

  it("leaves a closed frontmatter alone when the block has a --- line", () => {
    const old = "---\nid: x\n---\nbody\n";
    const before = appendBodyLength(old);
    const next = appendToText(old, "a\n---\nb");
    const tail = next.slice(old.length);
    expect(next).toBe("---\nid: x\n---\nbody\n\na\n---\nb\n");
    expect(appendWritten(next, before, tail)).toBe(true);
    expect(appendWritten(next + tail, before, tail)).toBe(false);
  });
});

describe("keys and urls", () => {
  it("accepts 1-128 characters of the key alphabet", () => {
    expect(isIdempotencyKey("inbox:01HZ.a_b-c")).toBe(true);
    expect(isIdempotencyKey("")).toBe(false);
    expect(isIdempotencyKey("a".repeat(129))).toBe(false);
    expect(isIdempotencyKey("a b")).toBe(false);
    expect(isIdempotencyKey("a/b")).toBe(false);
  });

  it("maps a socket url to its net origin", () => {
    expect(socketOrigin("wss://hub.example.com/path?q=1")).toBe(ORIGIN);
    expect(socketOrigin("wss://hub.example.com:443/")).toBe(ORIGIN);
    expect(socketOrigin("ws://localhost:8080/x")).toBe("http://localhost:8080");
    expect(socketOrigin("ws://hub.example.com/")).toBeNull();
    expect(socketOrigin("ws://127.0.0.1:1/")).toBe("http://127.0.0.1:1");
    expect(socketOrigin("wss://user@hub.example.com/")).toBeNull();
    expect(socketOrigin("wss://hub.example.com/#frag")).toBeNull();
    expect(socketOrigin("https://hub.example.com/")).toBeNull();
    expect(socketOrigin("wss://hub.example.com/a b")).toBeNull();
  });
});

describe("gate", () => {
  const perms = (...p: Permission[]) => ({ permissions: new Set(p) });
  it("answers unsupported on a 1.0 host and permission without the grant", () => {
    const params = { noteId: NOTE_A, text: "x" };
    expect(
      checkPluginRequest("notes.append", params, { ...perms("notes.append"), hostApi: "1.0" }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(checkPluginRequest("notes.append", params, perms("notes.read"))).toMatchObject({
      ok: false,
      error: { code: "permission" },
    });
    expect(checkPluginRequest("notes.append", params, perms("notes.append")).ok).toBe(true);
  });

  it.each([
    [{ noteId: NOTE_A, text: "" }],
    [{ noteId: NOTE_A, text: "a\u0000b" }],
    [{ noteId: NOTE_A, text: "x".repeat(262_145) }],
    [{ noteId: "nope", text: "x" }],
    [{ noteId: NOTE_A, text: "x", key: "bad key" }],
  ])("refuses append params %#", (params) => {
    expect(checkPluginRequest("notes.append", params, perms("notes.append"))).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
  });

  it("checks the target form of notes.create", () => {
    const p = perms("notes.create");
    const ok = (params: unknown) => checkPluginRequest("notes.create", params, p).ok;
    expect(ok({ notes: [{ name: "a", text: "b" }] })).toBe(true);
    expect(ok({ notes: [{ title: "a", body: "---\nx" }], group: null })).toBe(true);
    expect(ok({ notes: [{ title: null, body: "" }], group: "A/B", createGroup: true })).toBe(true);
    expect(ok({ notes: [{ title: "a", body: "b" }] })).toBe(false);
    expect(ok({ notes: [{ name: "a", text: "b" }], group: null })).toBe(false);
    expect(ok({ notes: [{ title: "a", body: "b" }], group: "A/../B" })).toBe(false);
    expect(ok({ notes: [{ title: "a", body: "b" }], group: "" })).toBe(false);
    expect(ok({ notes: [{ name: "a", text: "b" }], createGroup: true })).toBe(false);
    expect(ok({ notes: [{ name: "a", text: "b" }], key: "k" })).toBe(false); // a key needs the target form
    expect(ok({ notes: [{ title: "a", body: "b" }], group: null, key: "k" })).toBe(true);
    expect(ok({ notes: [{ title: "x".repeat(201), body: "b" }], group: null })).toBe(false);
  });

  it("checks the socket methods", () => {
    const p = perms("net");
    const ok = (m: string, params: unknown) => checkPluginRequest(m, params, p).ok;
    expect(ok("net.socket.open", { url: "wss://hub.example.com/x", protocols: ["v1"] })).toBe(true);
    expect(ok("net.socket.open", { url: "ws://hub.example.com/x" })).toBe(false);
    expect(ok("net.socket.send", { socket: 1, data: "x".repeat(64 * 1024) })).toBe(true);
    expect(ok("net.socket.send", { socket: 1, data: "x".repeat(64 * 1024 + 1) })).toBe(false);
    expect(ok("net.socket.send", { socket: 1, data: new Uint8Array(64 * 1024 + 1) })).toBe(false);
    expect(ok("net.socket.close", { socket: 1, code: 1000, reason: "bye" })).toBe(true);
    expect(ok("net.socket.close", { socket: 1, code: 1005 })).toBe(false);
  });

  it("refuses a 1.1 permission in a 1.0 manifest", () => {
    expect(
      () => new FakeHost({ manifest: validManifest({ permissions: ["notes.append"] }) }),
    ).toThrow(/needs api 1\.1/);
  });
});

describe("fake host: notes.append", () => {
  it("appends one block and returns the same result for a repeated key", async () => {
    const { host, client } = await startFakePlugin({
      manifest: manifest(),
      notes: [{ id: NOTE_A, title: "A", text: "---\r\nid: A\r\n---\r\n메모\r\n" }],
    });
    const first = await client.call("notes.append", {
      noteId: NOTE_A,
      text: "안녕\n---",
      key: "k:1",
    });
    expect(first.status).toBe("ok");
    expect(first.repeated).toBeUndefined();
    const text = host.noteText(NOTE_A);
    expect(text).toBe("---\r\nid: A\r\n---\r\n메모\r\n\r\n안녕\r\n---\r\n");
    const again = await client.call("notes.append", {
      noteId: NOTE_A,
      text: "안녕\n---",
      key: "k:1",
    });
    expect(again).toMatchObject({ status: "ok", repeated: true });
    expect(host.noteText(NOTE_A)).toBe(text);
    expect(host.appended).toHaveLength(1);
    await client.call("notes.append", { noteId: NOTE_A, text: "other", key: "k:2" });
    expect(host.appended).toHaveLength(2);
  });

  it("answers not-found for a missing note and read-only when the note cannot change", async () => {
    const { client } = await startFakePlugin({ manifest: manifest() });
    await expect(client.call("notes.append", { noteId: NOTE_B, text: "x" })).rejects.toMatchObject({
      code: "not-found",
    });
    const ro = await startFakePlugin({
      manifest: manifest(),
      notes: [{ id: NOTE_B, text: "a" }],
      readOnly: true,
    });
    await expect(ro.client.call("notes.append", { noteId: NOTE_B, text: "x" })).resolves.toEqual({
      status: "read-only",
    });
  });

  it("is rate limited at a burst of 10", async () => {
    const { client } = await startFakePlugin({
      manifest: manifest(),
      notes: [{ id: NOTE_A, text: "a" }],
      now: () => 0,
    });
    for (let i = 0; i < 10; i++) await client.call("notes.append", { noteId: NOTE_A, text: "x" });
    await expect(client.call("notes.append", { noteId: NOTE_A, text: "x" })).rejects.toMatchObject({
      code: "rate-limited",
    });
  });
});

describe("fake host: notes.create with a target group", () => {
  const body = "---\nnot: frontmatter\n---\ntext";
  it("writes the body as given in an existing group or the root", async () => {
    const { host, client } = await startFakePlugin({
      manifest: manifest(),
      notes: [{ id: NOTE_A, group: "Work/Inbox", text: "a" }],
    });
    const r = await client.call("notes.create", {
      notes: [{ title: "T", body }],
      group: "Work/Inbox",
      key: "m1",
    });
    expect(r.group).toBe("Work/Inbox");
    expect(host.noteText(r.ids[0]!).endsWith(`---\n${body}`)).toBe(true);
    expect(host.note(r.ids[0]!).summary.group).toBe("Work/Inbox");
    const root = await client.call("notes.create", {
      notes: [{ title: null, body: "x" }],
      group: null,
    });
    expect(root.group).toBeNull();
    expect(host.note(root.ids[0]!).summary.group).toBe("");
    const again = await client.call("notes.create", {
      notes: [{ title: "T", body }],
      group: "Work/Inbox",
      key: "m1",
    });
    expect(again).toEqual({ ...r, repeated: true });
    expect(host.createdIn).toHaveLength(2);
  });

  it("refuses a missing group, and asks before creating one", async () => {
    const asked: string[] = [];
    const { host, client } = await startFakePlugin({
      manifest: manifest(),
      groupDialog: ({ group }) => {
        asked.push(group);
        return group === "New/Yes";
      },
    });
    const note = [{ title: "T", body: "b" }];
    await expect(
      client.call("notes.create", { notes: note, group: "New/Yes" }),
    ).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(
      client.call("notes.create", { notes: note, group: "New/No", createGroup: true }),
    ).rejects.toMatchObject({ code: "declined" });
    const ok = await client.call("notes.create", {
      notes: note,
      group: "New/Yes",
      createGroup: true,
    });
    expect(ok.group).toBe("New/Yes");
    expect(host.groupsCreated).toEqual(["New/Yes"]);
    // The group exists now: no second dialog.
    await client.call("notes.create", { notes: note, group: "New/Yes", createGroup: true });
    expect(asked).toEqual(["New/No", "New/Yes"]);
  });

  it("keeps the 1.0 form working: a new group per call", async () => {
    const { client } = await startFakePlugin({ manifest: manifest() });
    const r = await client.call("notes.create", { notes: [{ name: "a", text: "b" }] });
    expect(r.group).toContain("Imported/");
  });
});

describe("fake host: device storage", () => {
  it("keeps device data apart from the vault store, with its own quota", async () => {
    const { host, client } = await startFakePlugin({ manifest: manifest(), deviceQuota: 200 });
    await client.call("storage.set", { key: "token", value: "vault" });
    await client.call("storage.set", { key: "token", value: "device", scope: "device" });
    expect(await client.call("storage.get", { key: "token" })).toEqual({ value: "vault" });
    expect(await client.call("storage.get", { key: "token", scope: "device" })).toEqual({
      value: "device",
    });
    expect(await client.call("storage.list", { scope: "device" })).toEqual({ keys: ["token"] });
    await expect(
      client.call("storage.set", { key: "big", value: "x".repeat(400), scope: "device" }),
    ).rejects.toMatchObject({ code: "quota" });
    await client.call("storage.delete", { key: "token", scope: "device" });
    expect(host.deviceData()).toEqual({});
    expect(host.storageData()).toEqual({ token: "vault" });
    await expect(
      client.call("storage.get", { key: "k", scope: "other" as never }),
    ).rejects.toMatchObject({ code: "invalid" });
  });
});

describe("fake host: net.socket", () => {
  const echo: FakeSocketServer = {
    onOpen: (c) => c.protocols[0] ?? "",
    onMessage: (c, d) => {
      c.send(d);
    },
  };

  it("opens, echoes and closes a socket", async () => {
    const { host, client } = await startFakePlugin({
      manifest: manifest(),
      sockets: { [ORIGIN]: echo },
    });
    const events: string[] = [];
    client.on("net.socket.opened", (d) => events.push(`opened:${d.protocol}`));
    client.on("net.socket.message", (d) => events.push(`message:${String(d.data)}`));
    client.on("net.socket.closed", (d) => events.push(`closed:${d.code}:${String(d.clean)}`));
    const { socket } = await client.call("net.socket.open", {
      url: "wss://hub.example.com/live?x=1",
      protocols: ["v1"],
    });
    await tick();
    await client.call("net.socket.send", { socket, data: "hi" });
    await client.call("net.socket.close", { socket, code: 1000 });
    await tick();
    expect(events).toEqual(["opened:v1", "message:hi", "closed:1000:true"]);
    await expect(client.call("net.socket.send", { socket, data: "x" })).rejects.toMatchObject({
      code: "not-found",
    });
    expect(host.openSockets()).toEqual([]);
  });

  it("refuses ungranted origins, plain ws off localhost and inactive origins", async () => {
    const { client } = await startFakePlugin({
      manifest: manifest(),
      grantedNet: [ORIGIN],
      sockets: { [ORIGIN]: echo, "http://localhost:8080": echo },
      inactiveNet: [],
    });
    const open = (url: string) => client.call("net.socket.open", { url });
    await expect(open("wss://other.example.com/")).rejects.toMatchObject({ code: "invalid" });
    await expect(open("ws://hub.example.com/")).rejects.toMatchObject({ code: "invalid" });
    await expect(open("ws://localhost:8080/")).rejects.toMatchObject({ code: "invalid" });
    const inactive = await startFakePlugin({
      manifest: manifest(),
      sockets: { [ORIGIN]: echo },
      inactiveNet: [ORIGIN],
    });
    await expect(
      inactive.client.call("net.socket.open", { url: "wss://hub.example.com/" }),
    ).rejects.toMatchObject({ code: "unavailable" });
    const noNet = await startFakePlugin({ manifest: manifest(), granted: ["storage"] });
    await expect(
      noNet.client.call("net.socket.open", { url: "wss://hub.example.com/" }),
    ).rejects.toMatchObject({ code: "permission" });
  });

  it("allows ws only to a granted localhost origin", async () => {
    const { client } = await startFakePlugin({
      manifest: manifest(),
      sockets: { "http://localhost:8080": echo },
    });
    const r = await client.call("net.socket.open", { url: "ws://localhost:8080/s" });
    expect(r.socket).toBeGreaterThan(0);
  });

  it("allows 4 open sockets per plugin", async () => {
    const { client } = await startFakePlugin({
      manifest: manifest(),
      sockets: { [ORIGIN]: echo },
      rateLimits: false,
    });
    for (let i = 0; i < 4; i++)
      await client.call("net.socket.open", { url: "wss://hub.example.com/" });
    await expect(
      client.call("net.socket.open", { url: "wss://hub.example.com/" }),
    ).rejects.toMatchObject({ code: "rate-limited" });
  });

  it("rate limits open at a burst of 3", async () => {
    const { client } = await startFakePlugin({
      manifest: manifest(),
      sockets: { [ORIGIN]: echo },
      now: () => 0,
    });
    for (let i = 0; i < 3; i++) {
      const { socket } = await client.call("net.socket.open", { url: "wss://hub.example.com/" });
      await client.call("net.socket.close", { socket });
    }
    await expect(
      client.call("net.socket.open", { url: "wss://hub.example.com/" }),
    ).rejects.toMatchObject({ code: "rate-limited" });
  });

  it("closes a socket whose server sends more than 1 MiB with 1009", async () => {
    let conn: Parameters<NonNullable<FakeSocketServer["onOpen"]>>[0] | undefined;
    const { client } = await startFakePlugin({
      manifest: manifest(),
      sockets: {
        [ORIGIN]: {
          onOpen: (c) => {
            conn = c;
          },
        },
      },
    });
    const closed: number[] = [];
    client.on("net.socket.closed", (d) => closed.push(d.code));
    await client.call("net.socket.open", { url: "wss://hub.example.com/" });
    await tick();
    conn!.send(new Uint8Array(1024 * 1024));
    conn!.send(new Uint8Array(1024 * 1024 + 1));
    await tick();
    expect(closed).toEqual([1009]);
  });

  it("closes a socket with 1008 when more than 256 messages are undelivered", async () => {
    let conn: Parameters<NonNullable<FakeSocketServer["onOpen"]>>[0] | undefined;
    const { client } = await startFakePlugin({
      manifest: manifest(),
      sockets: {
        [ORIGIN]: {
          onOpen: (c) => {
            conn = c;
          },
        },
      },
    });
    const closed: number[] = [];
    let received = 0;
    client.on("net.socket.closed", (d) => closed.push(d.code));
    client.on("net.socket.message", () => received++);
    await client.call("net.socket.open", { url: "wss://hub.example.com/" });
    await tick();
    for (let i = 0; i < 300; i++) conn!.send("m");
    await tick();
    expect(closed).toEqual([1008]);
    expect(received).toBe(256);
  });

  it("closes the sockets when the connection ends", async () => {
    const closes: number[] = [];
    const host = new FakeHost({
      manifest: manifest(),
      sockets: { [ORIGIN]: { onClose: (_c, code) => closes.push(code) } },
    });
    const client = host.client();
    await client.hello();
    await client.call("net.socket.open", { url: "wss://hub.example.com/" });
    host.close();
    expect(closes).toEqual([1001]);
  });
});

describe("user-chosen origins", () => {
  const slotManifest = (extra: Record<string, unknown> = {}) =>
    validManifest({
      api: "1.1",
      permissions: ["net", "storage"],
      net: [],
      netUser: [{ id: "host", label: "Inbox host" }],
      ...extra,
    });

  it("accepts a netUser slot without fixed origins and refuses bad slots", () => {
    expect(() => new FakeHost({ manifest: slotManifest() })).not.toThrow();
    const bad = (netUser: unknown) => () => new FakeHost({ manifest: slotManifest({ netUser }) });
    expect(bad([{ id: "Host", label: "x" }])).toThrow(/netUser/);
    expect(bad([{ id: "a", label: "" }])).toThrow(/netUser/);
    expect(
      bad([
        { id: "a", label: "x" },
        { id: "a", label: "y" },
      ]),
    ).toThrow(/duplicate/);
    expect(bad([{ id: "a", label: "x", extra: 1 }])).toThrow(/netUser/);
    // A localized label needs `en`, valid language tags and the length limit.
    expect(bad([{ id: "a", label: { ko: "서버" } }])).toThrow(/en/);
    expect(bad([{ id: "a", label: { en: "x".repeat(65) } }])).toThrow(/64/);
    expect(bad([{ id: "a", label: { en: "x", "not a tag": "y" } }])).toThrow(/language/);
    expect(
      () =>
        new FakeHost({
          manifest: slotManifest({ netUser: [{ id: "a", label: { en: "Server", ko: "서버" } }] }),
        }),
    ).not.toThrow();
    expect(() => new FakeHost({ manifest: slotManifest({ api: "1.0" }) })).toThrow(/api 1\.1/);
    expect(() => new FakeHost({ manifest: slotManifest({ permissions: ["storage"] }) })).toThrow(
      /net/,
    );
  });

  it("normalizes what the user types and refuses the rest", () => {
    expect(normalizeUserOrigin("https://Inbox.Example.com")).toBe("https://inbox.example.com");
    expect(normalizeUserOrigin("HTTPS://Example.com")).toBe("https://example.com");
    expect(normalizeUserOrigin("WSS://Inbox.Example.COM:8443")).toBe(
      "https://inbox.example.com:8443",
    );
    expect(normalizeUserOrigin("HTTP://LocalHost:8080")).toBe("http://localhost:8080");
    expect(normalizeUserOrigin("HTTP://Inbox.Example.com")).toBeNull();
    expect(normalizeUserOrigin("https://inbox.example.com:443")).toBe("https://inbox.example.com");
    expect(normalizeUserOrigin("wss://inbox.example.com:8443")).toBe(
      "https://inbox.example.com:8443",
    );
    expect(normalizeUserOrigin("http://localhost:8080")).toBe("http://localhost:8080");
    expect(normalizeUserOrigin("ws://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    for (const bad of [
      "https://inbox.example.com/path",
      "https://inbox.example.com/",
      "https://inbox.example.com?q=1",
      "https://inbox.example.com#f",
      "https://user@inbox.example.com",
      "https://*.example.com",
      "http://inbox.example.com",
      "ws://inbox.example.com",
      "ftp://inbox.example.com",
      "inbox.example.com",
      "https://localhost-only",
      "",
      42,
    ]) {
      expect(normalizeUserOrigin(bad), String(bad)).toBeNull();
    }
  });

  it("asks the user, grants the origin to sockets after a reload, and revokes it at once", async () => {
    const asked: string[] = [];
    const { host, client } = await startFakePlugin({
      manifest: slotManifest(),
      rateLimits: false,
      originDialog: ({ origin }) => {
        asked.push(origin);
        return !origin.includes("declined");
      },
      sockets: { "https://inbox.example.com": { onOpen: () => "" } },
    });
    expect(await client.call("net.userOrigin", { slot: "host" })).toEqual({ origin: null });
    await expect(
      client.call("net.requestOrigin", { slot: "nope", origin: "https://inbox.example.com" }),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      client.call("net.requestOrigin", { slot: "host", origin: "https://inbox.example.com/x" }),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      client.call("net.requestOrigin", { slot: "host", origin: "https://declined.example.com" }),
    ).rejects.toMatchObject({ code: "declined" });
    expect(host.userOrigin("host")).toBeNull();
    // Scheme and host typed in upper case are stored in lower case, so the origin works when it is used.
    const r = await client.call("net.requestOrigin", {
      slot: "host",
      origin: "HTTPS://Inbox.Example.com",
    });
    expect(r).toEqual({ origin: "https://inbox.example.com" });
    expect(host.userOrigin("host")).toBe("https://inbox.example.com");
    const ok = await client.call("net.requestOrigin", {
      slot: "host",
      origin: "https://inbox.example.com",
    });
    expect(ok).toEqual({ origin: "https://inbox.example.com" });
    expect(await client.call("net.userOrigin", { slot: "host" })).toEqual(ok);
    // The same origin again does not ask again.
    await client.call("net.requestOrigin", { slot: "host", origin: "https://inbox.example.com" });
    expect(asked.filter((o) => o === "https://inbox.example.com")).toHaveLength(1);
    // Active after the app reloads, like every granted origin.
    await expect(
      client.call("net.socket.open", { url: "wss://inbox.example.com/live" }),
    ).rejects.toMatchObject({ code: "unavailable" });
    host.reload();
    const { socket } = await client.call("net.socket.open", {
      url: "wss://inbox.example.com/live",
    });
    const closed: number[] = [];
    client.on("net.socket.closed", (d) => closed.push(d.code));
    host.removeUserOrigin("host");
    await tick();
    expect(closed).toEqual([1001]);
    expect(host.openSockets()).toEqual([]);
    expect(await client.call("net.userOrigin", { slot: "host" })).toEqual({ origin: null });
    await expect(
      client.call("net.socket.open", { url: "wss://inbox.example.com/live" }),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(socket).toBeGreaterThan(0);
  });

  it("keeps an origin that another slot still holds", async () => {
    const { host } = await startFakePlugin({
      manifest: slotManifest({
        netUser: [
          { id: "a", label: "A" },
          { id: "b", label: { en: "B", ko: "비" } },
        ],
      }),
      userOrigins: { a: "https://same.example.com", b: "https://same.example.com" },
      originDialog: () => true,
    });
    host.removeUserOrigin("a");
    expect(host.net.has("https://same.example.com")).toBe(true);
    host.removeUserOrigin("b");
    expect(host.net.has("https://same.example.com")).toBe(false);
  });

  it("replaces the origin of a slot only after a new dialog", async () => {
    const { host, client } = await startFakePlugin({
      manifest: slotManifest(),
      userOrigins: { host: "https://a.example.com" },
      originDialog: () => true,
    });
    expect(host.userOrigin("host")).toBe("https://a.example.com");
    await client.call("net.requestOrigin", { slot: "host", origin: "https://b.example.com" });
    expect(host.userOrigin("host")).toBe("https://b.example.com");
    expect(host.net.has("https://a.example.com")).toBe(false);
  });
});
