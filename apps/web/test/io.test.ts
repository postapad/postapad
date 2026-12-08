import { describe, expect, it } from "vitest";
import { MemoryBackend, createNoteText, parseNote, ulid, type Ulid } from "@postapad/core";
import { crc32, readZip, writeZip } from "../src/io/zip";
import { planExport, textBytes, exportArchiveName } from "../src/io/exportPlan";
import { decodeUtf8Strict, planImport, withNewId, type ImportFile } from "../src/io/importPlan";
import { collectExport } from "../src/io/actions";

const enc = (s: string) => new TextEncoder().encode(s);
const now = Date.UTC(2026, 11, 5, 12, 0, 0);
const file = (name: string, content: string | Uint8Array, lastModified?: number): ImportFile => ({
  name,
  bytes: typeof content === "string" ? enc(content) : content,
  lastModified,
});
const noteText = (id: string, body: string, extra = "") =>
  createNoteText(
    { id: id as Ulid, created: "2026-12-05T00:00:00.000Z", updated: "2026-12-05T00:00:00.000Z" },
    body,
  ) + extra;

describe("zip", () => {
  it("crc32 matches the known check value", () => {
    expect(crc32(enc("123456789"))).toBe(0xcbf43926);
  });
  it("round-trips entries with Korean names and empty files", () => {
    const entries = [
      { name: "a.md", data: enc("hello") },
      { name: "그룹/장보기.md", data: enc("우유\r\n계란") },
      { name: "empty.md", data: new Uint8Array() },
    ];
    const back = readZip(writeZip(entries));
    expect(back.map((e) => e.name)).toEqual(entries.map((e) => e.name));
    back.forEach((e, i) => expect([...e.data]).toEqual([...entries[i]!.data]));
  });
  it("detects corruption", () => {
    const z = writeZip([{ name: "a.md", data: enc("hello") }]);
    z[30 + 4] = z[30 + 4]! ^ 1; // flip a data byte
    expect(() => readZip(z)).toThrow(/CRC/);
    expect(() => readZip(new Uint8Array(10))).toThrow();
  });
});

describe("planExport", () => {
  const A = ulid();
  const B = ulid();
  const C = ulid();
  it("uses groups as folders and resolves collisions per folder", () => {
    const entries = planExport(
      [
        { id: A, text: noteText(A, "# Same\n"), group: "" },
        { id: B, text: noteText(B, "# Same\n"), group: "" },
        { id: C, text: noteText(C, "# Same\n"), group: "work/x" },
      ],
      "title",
    );
    expect(entries.map((e) => e.name).sort()).toEqual(
      ["Same (2).md", "Same.md", "work/x/Same.md"].sort(),
    );
  });
  it("keeps stored bytes exactly and names do not depend on the UI language", () => {
    const text = "﻿" + noteText(A, "한글\r\nline\r\n");
    const [e] = planExport([{ id: A, text, group: "" }], "title");
    expect([...e!.data]).toEqual([...textBytes(text)]);
  });
  it("adds attachments of exported notes only", () => {
    const entries = planExport([{ id: A, text: noteText(A, "x"), group: "" }], "id", [
      { noteId: A, name: "p.png", data: new Uint8Array([1]) },
      { noteId: B, name: "q.png", data: new Uint8Array([2]) },
    ]);
    expect(entries.map((e) => e.name)).toEqual([`${A}.md`, `attachments/${A}/p.png`]);
  });
  it("names the archive by local date", () => {
    expect(exportArchiveName(new Date(2026, 11, 5))).toBe("postapad-export-2026-12-05.zip");
  });
});

describe("planImport", () => {
  const ctx = () => ({ now, offsetMinutes: 540, newId: () => ulid() });
  it("adopts a plain file with id, created, updated and source", () => {
    const [it] = planImport(
      [file("dir\\notes 한글.txt", "just text\r\nmore", now - 5000)],
      new Set(),
      ctx(),
    );
    expect(it!.status).toBe("ready");
    if (it?.status !== "ready") return;
    const n = parseNote(it.text);
    expect(n.id).toBe(it.id);
    expect(n.metadata.known.source).toBe("notes 한글.txt");
    expect(n.metadata.known.created).toBe("2026-12-05T20:59:55+09:00");
    expect(n.metadata.known.updated).toBe("2026-12-05T21:00:00+09:00");
    expect(n.source.body).toBe("just text\r\nmore");
  });
  it("uses the import time as created when the file date is missing or cannot be written", () => {
    for (const bad of [undefined, NaN, 8.64e15]) {
      const [it] = planImport([file("a.txt", "x", bad)], new Set(), ctx());
      expect(it!.status).toBe("ready");
      if (it?.status !== "ready") return;
      expect(parseNote(it.text).metadata.known.created).toBe("2026-12-05T21:00:00+09:00");
    }
  });
  it("keeps a file with a new valid id byte for byte", () => {
    const text = "﻿" + noteText(ulid(), "본문\r\n");
    const [it] = planImport([file("a.md", text)], new Set(), ctx());
    expect(it).toMatchObject({ status: "ready", text });
  });
  it("flags an existing id as a conflict, also inside one batch, and keep-both changes only the id", () => {
    const id = ulid();
    const text = noteText(id, "body\r\n");
    const items = planImport([file("a.md", text), file("b.md", text)], new Set(), ctx());
    expect(items.map((i) => i.status)).toEqual(["ready", "conflict"]);
    const again = planImport([file("a.md", text)], new Set([id.toUpperCase()]), ctx());
    expect(again[0]!.status).toBe("conflict");
    const fresh = ulid();
    const swapped = withNewId(text, fresh);
    expect(parseNote(swapped).id).toBe(fresh);
    expect(swapped.replace(fresh, id)).toBe(text);
  });
  it("refuses invalid UTF-8, bad frontmatter, bad id and other types without altering anything", () => {
    const items = planImport(
      [
        file("bad.md", new Uint8Array([0x61, 0xff, 0xfe])),
        file("x.png", "x"),
        file("fm.md", "---\n- a\n- b\n---\nbody"),
        file("id.md", "---\nid: nope\n---\nbody"),
      ],
      new Set(),
      ctx(),
    );
    expect(items.map((i) => (i.status === "refused" ? i.reason : i.status))).toEqual([
      "invalid-utf8",
      "unsupported-type",
      "invalid-frontmatter",
      "invalid-id",
    ]);
  });
  it("decodes strictly and keeps the BOM", () => {
    expect(decodeUtf8Strict(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]))).toBe("﻿a");
    expect(decodeUtf8Strict(new Uint8Array([0xc3]))).toBeNull();
  });
  it("adopts an empty file", () => {
    const [it] = planImport([file("e.md", "")], new Set(), ctx());
    expect(it!.status).toBe("ready");
  });
});

describe("round trip", () => {
  it("export then import gives identical stored text (CRLF, Korean, BOM)", async () => {
    const b = new MemoryBackend();
    const texts = [
      noteText(ulid(), "# 한글 제목\r\n본문\r\n"),
      "﻿" + noteText(ulid(), "bom note\n"),
      noteText(ulid(), "unclosed\n```js\ncode"),
    ];
    for (const t of texts) await b.create(t);
    await b.create(noteText(ulid(), "# In group\n"), { group: "work" });
    const trashed = await b.create(noteText(ulid(), "# Gone\n"));
    await b.trash(trashed.id);
    const { notes, blobs } = await collectExport(b);
    expect(notes).toHaveLength(4); // trash excluded
    const zip = readZip(writeZip(planExport(notes, "title", blobs)));
    const files = zip.map((e) => file(e.name, e.data));
    const items = planImport(files, new Set(), { now, newId: () => ulid() });
    const got = items.map((i) => (i.status === "ready" ? i.text : "?")).sort();
    expect(got).toEqual(notes.map((n) => n.text).sort());
    expect(zip.some((e) => e.name.startsWith("work/"))).toBe(true);
  });
});

describe("vault files in exports and imports", () => {
  it("adds .postapad/labels.json byte for byte after the notes", () => {
    const A = ulid();
    const labels = '{\r\n  "version": 1, "labels": [{"name": "중요"}]\r\n}';
    const entries = planExport(
      [{ id: A, text: noteText(A, "x"), group: "" }],
      "id",
      [],
      [{ name: "labels.json", text: labels }],
    );
    expect(entries.map((e) => e.name)).toEqual([`${A}.md`, ".postapad/labels.json"]);
    expect(new TextDecoder().decode(entries[1]!.data)).toBe(labels);
  });

  it("never imports files from .postapad/ or other dot-folders as notes", () => {
    const items = planImport(
      [
        file(".postapad/labels.json", '{"version":1,"labels":[]}'),
        file("vault/.postapad/notes.md", "# not a note\n"),
        file(".git/HEAD.md", "x"),
        file(".postapad/skills/restyle.md", "# a skill file\n"),
        file("labels.json", "{}"),
        file("./ok.md", "# ok\n"),
      ],
      new Set(),
      { now, newId: () => ulid() },
    );
    expect(items.map((i) => [i.name, i.status === "refused" ? i.reason : i.status])).toEqual([
      ["labels.json", "reserved"],
      ["notes.md", "reserved"],
      ["HEAD.md", "reserved"],
      ["restyle.md", "reserved"],
      ["labels.json", "unsupported-type"],
      ["ok.md", "ready"],
    ]);
  });
});
