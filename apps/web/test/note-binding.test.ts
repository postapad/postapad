import { describe, expect, it } from "vitest";
import { MemoryBackend, createNoteText, ulid } from "@postapad/core";
import { splitForEditor } from "../src/editor/note-split";
import { recoverNotes } from "../src/notes/recovery";
import { PENDING_PREFIX, type PendingStorage } from "../src/storage/save-scheduler";

describe("splitForEditor", () => {
  it("prefix + body is always the original text", () => {
    const texts = [
      "",
      "plain\r\ntext",
      "---\nid: X\n---\nbody 안녕\r\n",
      "﻿---\r\nid: X\r\n---\r\nbody",
      "---\nunclosed\nbody",
      "body\n---\nnot frontmatter\n---\n",
    ];
    for (const t of texts) {
      const { prefix, body } = splitForEditor(t);
      expect(prefix + body).toBe(t);
    }
    expect(splitForEditor("---\nid: X\n---\nbody").body).toBe("body");
    expect(splitForEditor("﻿hello").prefix).toBe("﻿");
  });
});

class FakeStorage implements PendingStorage {
  private m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

async function seed(b: MemoryBackend, body: string) {
  const id = ulid();
  const now = new Date().toISOString();
  const text = createNoteText({ id, created: now, updated: now }, body);
  const sum = await b.create(text);
  return { id: sum.id, text, modifiedAt: sum.modifiedAt };
}
const pend = (s: FakeStorage, id: string, text: string, at: number) =>
  s.setItem(PENDING_PREFIX + id, JSON.stringify({ text, at }));

describe("recoverNotes", () => {
  it("restores newer pending text in place and clears the mirror", async () => {
    const b = new MemoryBackend();
    const s = new FakeStorage();
    const n = await seed(b, "old");
    pend(s, n.id, n.text.replace("old", "새 text\r\n"), n.modifiedAt + 10);
    const r = await recoverNotes(b, s);
    expect(r).toEqual({ restored: 1, copies: 0, failed: 0 });
    expect((await b.read(n.id)).text).toBe(n.text.replace("old", "새 text\r\n"));
    expect(s.length).toBe(0);
  });

  it("saves a copy when the stored note changed after the pending text", async () => {
    const b = new MemoryBackend();
    const s = new FakeStorage();
    const n = await seed(b, "old");
    pend(s, n.id, n.text.replace("old", "mine"), n.modifiedAt - 1);
    const r = await recoverNotes(b, s);
    expect(r).toEqual({ restored: 0, copies: 1, failed: 0 });
    expect((await b.read(n.id)).text).toBe(n.text); // untouched
    const all = await b.list();
    expect(all).toHaveLength(2);
    const copy = all.find((x) => x.id !== n.id)!;
    expect((await b.read(copy.id)).text.endsWith("mine")).toBe(true);
    expect(s.length).toBe(0);
  });

  it("saves a copy for a trashed note and does nothing for identical text", async () => {
    const b = new MemoryBackend();
    const s = new FakeStorage();
    const n = await seed(b, "old");
    const m = await seed(b, "same");
    await b.trash(n.id);
    pend(s, n.id, n.text.replace("old", "late edit"), n.modifiedAt + 1000);
    pend(s, m.id, m.text, 1);
    const r = await recoverNotes(b, s);
    expect(r.copies).toBe(1);
    expect((await b.read(n.id)).text).toBe(n.text);
    expect(s.length).toBe(0);
  });

  it("keeps a note whose id is gone as a note again", async () => {
    const b = new MemoryBackend();
    const s = new FakeStorage();
    const id = ulid();
    const now = new Date().toISOString();
    pend(s, id, createNoteText({ id, created: now, updated: now }, "lost"), Date.now());
    const r = await recoverNotes(b, s);
    expect(r.restored).toBe(1);
    expect((await b.read(id)).text.endsWith("lost")).toBe(true);
  });
});
