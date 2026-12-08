import { describe, expect, it } from "vitest";
import { MemoryBackend, StorageError } from "@postapad/core";
import {
  embeddedNames,
  filterRows,
  loadInventory,
  sortRows,
  trashIfUnused,
  totalBytes,
  type AttachmentRow,
} from "./inventory";
import { decodeAttachmentRef, encodeAttachmentRef } from "./drag";

const row = (over: Partial<AttachmentRow>): AttachmentRow => ({
  noteId: "N1",
  noteTitle: "Trip",
  noteTrashed: false,
  name: "a.txt",
  size: 10,
  type: "text/plain",
  modifiedAt: 1,
  trashedAt: null,
  embedded: false,
  ...over,
});

describe("embeddedNames", () => {
  it("finds embeds of stored names, ignoring case and code", () => {
    const text = "---\nid: X\n---\n![[A.TXT]]\n`![[b.txt]]`\n![[missing.txt]]\n";
    expect([...embeddedNames(text, ["a.txt", "b.txt"])]).toEqual(["a.txt"]);
  });
  it("is empty without embeds", () => {
    expect(embeddedNames("plain", ["a.txt"]).size).toBe(0);
  });
});

describe("embeddedNames in a code note", () => {
  it("counts an embed written in the code as a use", () => {
    const text = "---\nid: X\ncode: true\n---\n```\n![[a.txt]]\n```\n![[B.TXT|x]]\n";
    expect([...embeddedNames(text, ["a.txt", "b.txt", "c.txt"])].sort()).toEqual([
      "a.txt",
      "b.txt",
    ]);
  });
});

describe("filterRows and sortRows", () => {
  const rows = [
    row({ name: "big.pdf", size: 900, type: "application/pdf", modifiedAt: 5 }),
    row({ name: "note.txt", size: 5, embedded: true, noteTitle: "Plans", modifiedAt: 9 }),
    row({ name: "old.txt", size: 7, trashedAt: 3 }),
  ];
  it("hides deleted files unless asked", () => {
    expect(filterRows(rows, "", "all").map((r) => r.name)).toEqual(["big.pdf", "note.txt"]);
    expect(filterRows(rows, "", "deleted").map((r) => r.name)).toEqual(["old.txt"]);
    expect(filterRows(rows, "", "unused").map((r) => r.name)).toEqual(["big.pdf"]);
  });
  it("searches name, type and note title", () => {
    expect(filterRows(rows, "PDF", "all").map((r) => r.name)).toEqual(["big.pdf"]);
    expect(filterRows(rows, "plans", "all").map((r) => r.name)).toEqual(["note.txt"]);
  });
  it("sorts and totals", () => {
    expect(sortRows(rows, "size").map((r) => r.name)).toEqual(["big.pdf", "old.txt", "note.txt"]);
    expect(sortRows(rows, "date").map((r) => r.name)).toEqual(["note.txt", "big.pdf", "old.txt"]);
    expect(totalBytes(rows)).toBe(912);
  });
});

describe("loadInventory", () => {
  it("lists attachments with their use and keeps deleted ones", async () => {
    const b = new MemoryBackend();
    const id = "01HZX0000000000000000000AA";
    await b.create(`---\nid: ${id}\n---\nSee\n\n![[a.txt]]\n`);
    await b.putBlob(id, "a.txt", new Uint8Array([1, 2]), { type: "text/plain" });
    await b.putBlob(id, "b.bin", new Uint8Array([3]));
    await b.trashBlob(id, "b.bin");
    const rows = await loadInventory(b, [{ id, title: "T", trashed: false }]);
    expect(rows.map((r) => [r.name, r.embedded, r.trashedAt !== null])).toEqual([
      ["a.txt", true, false],
      ["b.bin", false, true],
    ]);
  });
});

describe("loadInventory with the bulk call", () => {
  const id = "01HZX0000000000000000000AC";
  it("uses one listAllBlobs call, also for notes in the trash", async () => {
    const b = new MemoryBackend();
    await b.create(`---
id: ${id}
---
plain
`);
    await b.putBlob(id, "a.txt", new Uint8Array([1]));
    await b.trash(id);
    let bulk = 0;
    let single = 0;
    const all = b.listAllBlobs.bind(b);
    b.listAllBlobs = (o) => {
      bulk++;
      return all(o);
    };
    b.listBlobs = () => {
      single++;
      return Promise.resolve([]);
    };
    const rows = await loadInventory(b, [{ id, title: "T", trashed: true }]);
    expect(rows.map((r) => [r.name, r.noteTrashed])).toEqual([["a.txt", true]]);
    expect([bulk, single]).toEqual([1, 0]);
  });
  it("falls back to per-note calls when the bulk call is unsupported", async () => {
    const b = new MemoryBackend();
    await b.create(`---
id: ${id}
---
plain
`);
    await b.putBlob(id, "a.txt", new Uint8Array([1]));
    b.listAllBlobs = () => Promise.reject(new StorageError("unsupported", "old shell"));
    const rows = await loadInventory(b, [{ id, title: "T", trashed: false }]);
    expect(rows.map((r) => r.name)).toEqual(["a.txt"]);
  });
  it("lets a note in the trash have its file deleted and restored", async () => {
    const b = new MemoryBackend();
    await b.create(`---
id: ${id}
---
plain
`);
    await b.putBlob(id, "a.txt", new Uint8Array([1]));
    await b.trash(id);
    expect(await trashIfUnused(b, id, "a.txt", () => Promise.resolve())).toBe(true);
    await b.restoreBlob(id, "a.txt");
    expect((await b.listBlobs(id)).map((x) => x.name)).toEqual(["a.txt"]);
  });
});

describe("drag payload", () => {
  it("round-trips and rejects junk", () => {
    const ref = { noteId: "N", name: "a b.txt" };
    expect(decodeAttachmentRef(encodeAttachmentRef(ref))).toEqual(ref);
    expect(decodeAttachmentRef("nope")).toBeNull();
    expect(decodeAttachmentRef('{"noteId":1}')).toBeNull();
    expect(decodeAttachmentRef(undefined)).toBeNull();
  });
});

describe("trashIfUnused", () => {
  const setup = async (id: string): Promise<MemoryBackend> => {
    const b = new MemoryBackend();
    await b.create(`---\nid: ${id}\n---\nplain\n`);
    await b.putBlob(id, "a.txt", new Uint8Array([1]), { type: "text/plain" });
    return b;
  };
  it("flushes first and refuses a file the note now embeds", async () => {
    const id = "01HZX0000000000000000000AB";
    const b = await setup(id);
    const rec = await b.read(id);
    let flushed = 0;
    const settle = async (): Promise<void> => {
      flushed++;
      await b.write(id, rec.text + "\n![[a.txt]]\n", { expectedRev: rec.rev });
    };
    expect(await trashIfUnused(b, id, "a.txt", settle)).toBe(false);
    expect(flushed).toBe(1);
    expect((await b.listBlobs(id)).map((i) => i.name)).toEqual(["a.txt"]);
  });
  it("trashes an unused file", async () => {
    const id = "01HZX0000000000000000000AC";
    const b = await setup(id);
    expect(await trashIfUnused(b, id, "a.txt", async () => undefined)).toBe(true);
    expect(await b.listBlobs(id)).toEqual([]);
  });
});
