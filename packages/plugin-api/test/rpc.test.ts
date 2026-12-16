import { describe, expect, it } from "vitest";
import {
  checkApplyParams,
  checkItemOp,
  checkPluginEvent,
  checkPluginRequest,
  createPortPair,
  isNoteDate,
  MAX_MESSAGE_BYTES,
  parseMessage,
  PLUGIN_METHODS,
  PluginClient,
  RateLimiter,
  RpcEndpoint,
  RpcFailure,
  type Permission,
} from "../src/index";
import { NOTE_A } from "./helpers";

const all = new Set<Permission>([
  "notes.read",
  "notes.read.text",
  "items.write",
  "notes.create",
  "storage",
  "editor.activity",
  "ai",
  "ledger.head",
  "net",
]);

describe("parseMessage", () => {
  it("classifies the four envelopes", () => {
    expect(parseMessage({ id: 1, method: "storage.get", params: { key: "a" } }).ok).toBe(true);
    expect(parseMessage({ id: 1, result: {} }).ok).toBe(true);
    expect(parseMessage({ id: 1, error: { code: "permission" } }).ok).toBe(true);
    expect(parseMessage({ event: "keys.forward", data: {} }).ok).toBe(true);
  });

  it("rejects malformed envelopes", () => {
    for (const bad of [
      null,
      "x",
      { id: 0, method: "a", params: {} },
      { id: 1.5, method: "a", params: {} },
      { id: 2 ** 31, method: "a", params: {} },
      { id: 1, method: "A.b", params: {} },
      { id: 1, method: "a..b", params: {} },
      { id: 1, method: "a", params: {}, extra: 1 },
      { id: 1, method: "a" },
      { id: 1, result: 1, error: { code: "x" } },
      { event: "", data: 1 },
      { id: 1, error: "permission" },
    ]) {
      expect(parseMessage(bad)).toMatchObject({ ok: false, error: { code: "invalid" } });
    }
  });

  it("maps unknown error codes to failed and caps the message", () => {
    const r = parseMessage({ id: 1, error: { code: "boom", message: "x".repeat(1000) } });
    expect(r).toMatchObject({ ok: true, message: { id: 1, error: { code: "failed" } } });
  });

  it("refuses messages over 4 MiB", () => {
    const big = {
      id: 1,
      method: "storage.set",
      params: { key: "k", value: "x".repeat(MAX_MESSAGE_BYTES) },
    };
    expect(parseMessage(big)).toEqual({ ok: false, error: { code: "too-large" } });
    const bin = { id: 1, result: { bytes: new Uint8Array(MAX_MESSAGE_BYTES + 1) } };
    expect(parseMessage(bin)).toEqual({ ok: false, error: { code: "too-large" } });
  });
});

describe("checkPluginRequest", () => {
  it("answers unsupported for unknown methods (feature detection)", () => {
    expect(checkPluginRequest("notes.delete", {}, { permissions: all })).toMatchObject({
      ok: false,
      error: { code: "unsupported" },
    });
  });

  it("checks the permission before the params", () => {
    const r = checkPluginRequest(
      "notes.getText",
      { id: "bad" },
      { permissions: new Set(["notes.read"]) },
    );
    expect(r).toMatchObject({
      ok: false,
      error: { code: "permission", message: "notes.read.text" },
    });
    expect(checkPluginRequest("notes.getText", { id: "bad" }, { permissions: all })).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
    expect(checkPluginRequest("notes.getText", { id: NOTE_A }, { permissions: all }).ok).toBe(true);
  });

  it("gives every method a permission decision and a rate limit", () => {
    for (const [name, spec] of Object.entries(PLUGIN_METHODS)) {
      expect(spec.rate.burst, name).toBeGreaterThan(0);
      expect(["1.0", "1.1", "1.2"], name).toContain(spec.since);
    }
    for (const m of ["notes.append", "net.socket.open", "net.socket.send", "net.socket.close"]) {
      expect(PLUGIN_METHODS[m as keyof typeof PLUGIN_METHODS].since, m).toBe("1.1");
    }
    expect(PLUGIN_METHODS["ui.openNote"].permission).toBeNull();
    expect(PLUGIN_METHODS["ledger.anchor"].permission).toBe("ledger.head");
  });

  it.each([
    ["storage.set", { key: "k", value: undefined }],
    ["storage.set", { key: "k", value: new Uint8Array(1) }],
    ["storage.set", { key: "", value: 1 }],
    ["storage.get", { key: "k", extra: 1 }],
    ["notes.snapshot", { limit: 0 }],
    ["notes.create", { notes: [{ name: "a/b", text: "" }] }],
    ["notes.create", { notes: [] }],
    ["ai.submit", { skill: "s", prompt: "p", noteIds: [] }],
    ["ai.submit", { noteIds: [] }],
    ["net.fetch", { url: "https://a.example", headers: { Cookie: "x" } }],
    ["net.fetch", { url: "https://a.example", method: "CONNECT" }],
    ["net.fetch", { url: "file:///etc/passwd" }],
    ["ledger.anchor", { seq: 1, hash: "ab", kind: "ots", proof: "" }],
    ["ui.openNote", { id: "nope" }],
  ])("rejects %s %j", (method, params) => {
    expect(checkPluginRequest(method, params, { permissions: all })).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
  });

  it("forwards only shortcut keys", () => {
    const key = {
      key: "k",
      code: "KeyK",
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    };
    expect(checkPluginEvent("keys.forward", key)).toBeNull();
    expect(checkPluginEvent("keys.forward", { ...key, key: "Escape", ctrlKey: false })).toBeNull();
    expect(checkPluginEvent("keys.forward", { ...key, ctrlKey: false })).toMatchObject({
      code: "invalid",
    });
    expect(
      checkPluginEvent("keys.forward", { ...key, shiftKey: true, ctrlKey: false }),
    ).toMatchObject({
      code: "invalid",
    });
    expect(checkPluginEvent("nope", {})).toMatchObject({ code: "unsupported" });
  });
});

describe("item ops", () => {
  it("accepts every op shape", () => {
    for (const op of [
      { op: "toggle", fp: "fp1" },
      { op: "resolve", fp: "fp1", label: "todo" },
      { op: "unresolve", fp: "fp1", label: "todo" },
      { op: "replaceLabel", fp: "fp1", from: "todo", to: "doing" },
      { op: "setDates", target: "fp1", due: "2026-12-31" },
      { op: "setDates", target: "note", start: null, due: "2026-12-05T13:20:00+09:00" },
      { op: "setNoteKeys", keys: { status: "doing", pinned: true, topics: ["a"], color: null } },
      { op: "appendItem", text: "- [ ] new card [todo]" },
    ]) {
      expect(checkItemOp(op), JSON.stringify(op)).toBeNull();
    }
  });

  it.each([
    { op: "delete", fp: "fp1" },
    { op: "toggle" },
    { op: "toggle", fp: "fp1", extra: true },
    { op: "resolve", fp: "fp1", label: "[todo]" },
    { op: "resolve", fp: "fp1", label: " todo" },
    { op: "setDates", target: "fp1" },
    { op: "setDates", target: "fp1", due: "2026-02-30" },
    { op: "setDates", target: "fp1", due: "2026-12-05 17:00" },
    { op: "setNoteKeys", keys: {} },
    { op: "setNoteKeys", keys: { id: "x" } },
    { op: "setNoteKeys", keys: { Updated: "x" } },
    { op: "setNoteKeys", keys: { postapad: 2 } },
    { op: "setNoteKeys", keys: { title: "x" } },
    { op: "setNoteKeys", keys: { pinned: "yes" } },
    { op: "setNoteKeys", keys: { status: { nested: 1 } } },
    { op: "setNoteKeys", keys: { status: ["a"] } },
    { op: "appendItem", text: "two\nlines" },
    { op: "appendItem", text: "" },
  ])("rejects %j", (op) => {
    expect(checkItemOp(op)).not.toBeNull();
  });

  it("caps the op list and checks note id and rev", () => {
    const op = { op: "toggle", fp: "f" };
    expect(checkApplyParams({ noteId: NOTE_A, noteRev: "r1", ops: [op] })).toBeNull();
    expect(checkApplyParams({ noteId: "x", noteRev: "r1", ops: [op] })).not.toBeNull();
    expect(checkApplyParams({ noteId: NOTE_A, noteRev: "", ops: [op] })).not.toBeNull();
    expect(checkApplyParams({ noteId: NOTE_A, noteRev: "r1", ops: [] })).not.toBeNull();
    expect(
      checkApplyParams({ noteId: NOTE_A, noteRev: "r1", ops: Array(101).fill(op) }),
    ).not.toBeNull();
  });

  it("validates dates by the calendar", () => {
    expect(isNoteDate("2024-02-29")).toBe(true);
    expect(isNoteDate("2100-02-29")).toBe(false);
    expect(isNoteDate("2026-12-05T24:00:00Z")).toBe(false);
    expect(isNoteDate("2026-12-05T23:59:60.5-05:30")).toBe(true);
    expect(isNoteDate("2026-12-05T13:20+09:00")).toBe(false);
  });
});

describe("RateLimiter", () => {
  it("allows a burst, then refills per second", () => {
    let now = 0;
    const r = new RateLimiter(() => now);
    const limit = { burst: 2, perSecond: 1 };
    expect([r.take("m", limit), r.take("m", limit), r.take("m", limit)]).toEqual([
      true,
      true,
      false,
    ]);
    now = 999;
    expect(r.take("m", limit)).toBe(false);
    now = 2000;
    expect(r.take("m", limit)).toBe(true);
    expect(r.take("other", limit)).toBe(true);
  });
});

describe("RpcEndpoint and PluginClient", () => {
  it("correlates requests both ways and passes errors as codes", async () => {
    const [a, b] = createPortPair();
    const host = new RpcEndpoint(a, {
      request: (method, params) => {
        if (method === "storage.get") return { value: (params as { key: string }).key };
        throw new RpcFailure("unsupported", method);
      },
    });
    const client = new PluginClient(b);
    client.handle("command.run", ({ id }) => {
      expect(id).toBe("go");
      return {};
    });
    expect(await client.call("storage.get", { key: "k" })).toEqual({ value: "k" });
    await expect(client.call("ledger.head", {})).rejects.toMatchObject({ code: "unsupported" });
    expect(await host.request("ping", {})).toEqual({});
    expect(await host.request("command.run", { id: "go" })).toEqual({});
    await expect(host.request("export.run", {})).rejects.toMatchObject({ code: "unsupported" });
    client.close();
    await expect(client.call("storage.get", { key: "k" })).rejects.toMatchObject({
      code: "closed",
    });
    host.close();
  });

  it("answers a malformed request with invalid and reports it", async () => {
    const [a, b] = createPortPair();
    const seen: string[] = [];
    new RpcEndpoint(a, { invalid: (e) => seen.push(e.code) });
    const replies: unknown[] = [];
    b.addEventListener("message", (e) => replies.push(e.data));
    b.postMessage({ id: 7, method: "Bad Name", params: {} });
    await new Promise((r) => setTimeout(r, 0));
    expect(seen).toEqual(["invalid"]);
    expect(replies).toEqual([{ id: 7, error: { code: "invalid", message: "bad method name" } }]);
  });

  it("clones messages like a MessagePort", async () => {
    const [a, b] = createPortPair();
    const got: unknown[] = [];
    b.addEventListener("message", (e) => got.push(e.data));
    const sent = { event: "theme", data: { tokens: { "--x": "1" } } };
    a.postMessage(sent);
    sent.data.tokens["--x"] = "2";
    await Promise.resolve();
    await Promise.resolve();
    expect(got).toEqual([{ event: "theme", data: { tokens: { "--x": "1" } } }]);
    expect(() => a.postMessage({ f: () => 1 })).toThrow();
  });
});
