import { describe, expect, it } from "vitest";
import { FakeHost, startFakePlugin, type FakeNote } from "../src/testing";
import type { NotesDelta } from "../src/index";
import { HASH, NOTE_A, NOTE_B, validManifest } from "./helpers";

const notes: FakeNote[] = [
  {
    id: NOTE_A,
    title: "Tasks",
    items: [
      { kind: "checkbox", text: "buy milk", checked: false },
      { kind: "label", text: "ship it [todo]", labels: [{ name: "todo", resolved: false }] },
    ],
    links: [NOTE_B],
  },
  { id: NOTE_B, title: "Other", text: "hello" },
];

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("FakeHost", () => {
  it("refuses an invalid manifest", () => {
    expect(() => new FakeHost({ manifest: validManifest({ id: "X" }) })).toThrow(
      /invalid manifest/,
    );
  });

  it("handshakes and reports permissions in force", async () => {
    const { hello } = await startFakePlugin({
      manifest: validManifest(),
      granted: ["notes.read"],
      locale: "ko",
    });
    expect(hello).toMatchObject({
      api: "1.1",
      pluginId: "kanban-test",
      locale: "ko",
      surface: { kind: "view", id: "board", placement: "side" },
    });
    expect(hello.permissions.sort()).toEqual(["notes.read", "storage"]);
  });

  it("refuses calls before hello and incompatible API versions", async () => {
    const host = new FakeHost({ manifest: validManifest() });
    const client = host.client();
    await expect(client.call("storage.get", { key: "k" })).rejects.toMatchObject({
      code: "invalid",
    });
    await expect(client.hello("2.0")).rejects.toMatchObject({ code: "unsupported" });
    const old = new FakeHost({ manifest: validManifest({ api: "1.1" }), hostApi: "1.0" });
    await expect(old.client().hello()).rejects.toMatchObject({ code: "unsupported" });
  });

  it("enforces permissions with error: permission", async () => {
    const { host, client } = await startFakePlugin({
      manifest: validManifest(),
      granted: [],
      notes,
    });
    await expect(client.call("notes.snapshot", {})).rejects.toMatchObject({ code: "permission" });
    await expect(client.call("notes.getText", { id: NOTE_A })).rejects.toMatchObject({
      code: "permission",
    });
    expect(host.calls.map((c) => c.error)).toEqual([undefined, "permission", "permission"]);
  });

  it("serves a pinned, paged snapshot", async () => {
    const { host, client } = await startFakePlugin({
      manifest: validManifest(),
      notes,
      pageSize: 1,
    });
    const p1 = await client.call("notes.snapshot", {});
    expect(p1.notes.map((n) => n.id)).toEqual([NOTE_A]);
    expect(p1.items).toHaveLength(2);
    expect(p1.links).toEqual([{ from: NOTE_A, to: NOTE_B }]);
    host.editNote({ id: NOTE_B, title: "Changed" });
    const p2 = await client.call("notes.snapshot", { cursor: p1.cursor! });
    expect(p2.rev).toBe(p1.rev);
    expect(p2.notes[0]!.title).toBe("Other");
    expect(p2.cursor).toBeNull();
    await expect(client.call("notes.snapshot", { cursor: p1.cursor! })).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("applies guarded item ops: ok, stale, conflict, read-only", async () => {
    const { host, client } = await startFakePlugin({ manifest: validManifest(), notes });
    const deltas: NotesDelta[] = [];
    client.on("notes.changed", (d) => deltas.push(d));
    await client.call("notes.subscribe", {});
    const snap = await client.call("notes.snapshot", {});
    const note = snap.notes.find((n) => n.id === NOTE_A)!;
    const [box, labelled] = snap.items;

    const ok = await client.call("items.apply", {
      noteId: NOTE_A,
      noteRev: note.rev,
      ops: [
        { op: "toggle", fp: box!.fp },
        { op: "replaceLabel", fp: labelled!.fp, from: "todo", to: "done" },
        { op: "setNoteKeys", keys: { status: "doing", pinned: true } },
      ],
    });
    expect(ok).toEqual({ status: "ok", rev: "r2" });
    const after = host.note(NOTE_A);
    expect(after.items[0]!.checked).toBe(true);
    expect(after.items[1]!.labels).toEqual([{ name: "done", resolved: false }]);
    expect(after.items[0]!.fp).not.toBe(box!.fp);
    expect(after.summary.pinned).toBe(true);
    expect(after.keys).toEqual({ status: "doing" });
    expect(after.summary.keys).toEqual({ status: "doing" });

    await tick();
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.notes[0]!.rev).toBe("r2");
    expect(deltas[0]!.notes[0]!.keys).toEqual({ status: "doing" });

    // Old fingerprint: the line changed.
    expect(
      await client.call("items.apply", {
        noteId: NOTE_A,
        noteRev: "r2",
        ops: [{ op: "toggle", fp: box!.fp }],
      }),
    ).toMatchObject({ status: "stale" });
    // Old note revision.
    expect(
      await client.call("items.apply", {
        noteId: NOTE_A,
        noteRev: note.rev,
        ops: [{ op: "toggle", fp: after.items[0]!.fp }],
      }),
    ).toEqual({ status: "conflict" });
    // A failed op leaves the note untouched (all or nothing).
    expect(host.note(NOTE_A).summary.rev).toBe("r2");

    const ro = await startFakePlugin({ manifest: validManifest(), notes, readOnly: true });
    expect(
      await ro.client.call("items.apply", {
        noteId: NOTE_A,
        noteRev: "r1",
        ops: [{ op: "toggle", fp: "x" }],
      }),
    ).toEqual({ status: "read-only" });
  });

  it("appends items and sets dates", async () => {
    const { host, client } = await startFakePlugin({ manifest: validManifest(), notes });
    const r = await client.call("items.apply", {
      noteId: NOTE_A,
      noteRev: "r1",
      ops: [
        { op: "appendItem", text: "- [ ] new card [doing]" },
        { op: "setDates", target: "note", due: "2026-12-31" },
      ],
    });
    expect(r.status).toBe("ok");
    const n = host.note(NOTE_A);
    expect(n.items[2]).toMatchObject({
      kind: "checkbox",
      checked: false,
      labels: [{ name: "doing" }],
    });
    expect(n.summary.due).toBe("2026-12-31");
    expect(n.summary.labels).toEqual(["todo", "doing"]);
  });

  it("keeps plugin storage with a quota", async () => {
    const { host, client } = await startFakePlugin({
      manifest: validManifest(),
      storageQuota: 100,
    });
    await client.call("storage.set", { key: "board/1", value: { cols: ["a", "b"] } });
    await client.call("storage.set", { key: "other", value: 1 });
    expect(await client.call("storage.get", { key: "board/1" })).toEqual({
      value: { cols: ["a", "b"] },
    });
    expect(await client.call("storage.list", { prefix: "board/" })).toEqual({ keys: ["board/1"] });
    await expect(
      client.call("storage.set", { key: "big", value: "x".repeat(200) }),
    ).rejects.toMatchObject({
      code: "quota",
    });
    await client.call("storage.delete", { key: "other" });
    expect(host.storageData()).toEqual({ "board/1": { cols: ["a", "b"] } });
  });

  it("rate-limits per method", async () => {
    let now = 0;
    const { client } = await startFakePlugin({ manifest: validManifest(), notes, now: () => now });
    const calls = Array.from({ length: 21 }, () =>
      client
        .call("items.apply", { noteId: NOTE_A, noteRev: "r0", ops: [{ op: "toggle", fp: "x" }] })
        .then(
          () => "ok",
          (e: unknown) => (e as { code: string }).code,
        ),
    );
    const results = await Promise.all(calls);
    expect(results.filter((r) => r === "rate-limited")).toHaveLength(1);
    now = 10_000;
    await expect(
      client.call("items.apply", {
        noteId: NOTE_A,
        noteRev: "r0",
        ops: [{ op: "toggle", fp: "x" }],
      }),
    ).resolves.toEqual({ status: "conflict" });
  });

  it("brokers net only to granted origins", async () => {
    const manifest = validManifest({
      permissions: ["net"],
      net: ["https://a.example", "https://b.example"],
    });
    const { client } = await startFakePlugin({
      manifest,
      grantedNet: ["https://a.example"],
      fetch: () => ({ status: 200, headers: {}, body: new Uint8Array([1, 2]) }),
    });
    const res = await client.call("net.fetch", { url: "https://a.example/x" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(new Uint8Array([1, 2]));
    await expect(client.call("net.fetch", { url: "https://b.example/" })).rejects.toMatchObject({
      code: "permission",
    });
    await expect(client.call("net.fetch", { url: "https://c.example/" })).rejects.toMatchObject({
      code: "permission",
    });
  });

  it("runs commands, importers and exporters and validates their output", async () => {
    const manifest = validManifest({
      permissions: ["notes.create", "notes.read.text"],
      files: { "main.js": HASH },
      contributes: {
        commands: [{ id: "hello", title: { en: "Hello" } }],
        importers: [{ id: "txt", title: { en: "Text" }, extensions: [".txt"] }],
        exporters: [{ id: "txt", title: { en: "Text" }, extension: ".txt" }],
      },
    });
    const { host, client, hello } = await startFakePlugin({ manifest, notes });
    expect(hello.surface).toEqual({ kind: "background" });
    let ran = 0;
    client.handle("command.run", () => {
      ran++;
      return {};
    });
    client.handle("import.run", ({ files }) => ({
      notes: files.map((f) => ({
        name: f.name.replace(/\.txt$/, ""),
        text: new TextDecoder().decode(f.bytes),
      })),
    }));
    client.handle("export.run", ({ notes: list }) => ({
      files: list.map((n) => ({ name: `${n.title}.txt`, bytes: new TextEncoder().encode(n.text) })),
    }));
    await host.runCommand("hello");
    expect(ran).toBe(1);
    expect(await host.ping()).toEqual({});
    const imported = await host.runImport("txt", [
      { name: "a.txt", bytes: new TextEncoder().encode("A") },
    ]);
    expect(imported.ids).toHaveLength(1);
    expect(imported.group).toMatch(/^Imported\//);
    const exported = await host.runExport("txt", [NOTE_B]);
    expect(exported.files[0]!.name).toBe("Other.txt");
    client.handle("export.run", () => ({ files: [{ name: "../evil", bytes: new Uint8Array() }] }));
    await expect(host.runExport("txt", [NOTE_B])).rejects.toMatchObject({ code: "invalid" });
  });

  it("streams editor activity and accepts only valid plugin events", async () => {
    const manifest = validManifest({ permissions: ["editor.activity", "storage"] });
    const { host, client } = await startFakePlugin({ manifest });
    const seen: unknown[] = [];
    client.on("editor.activity", (d) => seen.push(d));
    expect(await client.call("editor.subscribe", {})).toEqual({ typing: false, noteId: null });
    host.setTyping(true);
    client.emit("keys.forward", {
      key: "k",
      code: "KeyK",
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    });
    client.emit("keys.forward", {
      key: "a",
      code: "KeyA",
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    });
    await tick();
    expect(seen).toEqual([{ typing: true }]);
    expect(host.events).toHaveLength(1);
    expect(host.rejectedEvents).toEqual([{ event: "keys.forward", code: "invalid" }]);
  });

  it("records ledger anchors, AI jobs and open-note requests", async () => {
    const head = { seq: 5, hash: "a".repeat(64) };
    const manifest = validManifest({ permissions: ["ledger.head", "ai"] });
    const { host, client } = await startFakePlugin({
      manifest,
      notes,
      ledgerHead: head,
      ai: () => "rejected",
    });
    expect(await client.call("ledger.head", {})).toEqual({ head });
    await client.call("ledger.anchor", { ...head, kind: "ots", proof: "AAEC" });
    await expect(
      client.call("ledger.anchor", { seq: 6, hash: head.hash, kind: "ots", proof: "" }),
    ).rejects.toMatchObject({
      code: "invalid",
    });
    expect(host.anchors).toHaveLength(1);
    expect(await client.call("ai.submit", { skill: "kanban", noteIds: [NOTE_A] })).toEqual({
      outcome: "rejected",
    });
    await client.call("ui.openNote", { id: NOTE_A });
    await expect(
      client.call("ui.openNote", { id: "01HZZZZZZZZZZZZZZZZZZZZZZC" }),
    ).rejects.toMatchObject({
      code: "not-found",
    });
    expect(host.opened).toEqual([{ id: NOTE_A }]);
  });
});
