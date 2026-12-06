import { describe, expect, it } from "vitest";
import { MemoryBackend, createNoteText, ulid } from "@postapad/core";
import { editorPrefix, joinNote, splitForEditor } from "../src/editor/note-split";
import { copyText, recoverNotes } from "../src/notes/recovery";
import {
  PENDING_PREFIX,
  SaveScheduler,
  readPending,
  type PendingStorage,
} from "../src/storage/save-scheduler";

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

describe("editorPrefix / joinNote", () => {
  it("a closing line without a line break gets one in the editor, and in the file once the body has text", () => {
    const bare = "---\r\nid: X\r\n---";
    expect(splitForEditor(bare)).toEqual({ prefix: bare, body: "" });
    expect(editorPrefix(bare)).toBe(bare + "\r\n");
    expect(editorPrefix("---\rid: X\r---")).toBe("---\rid: X\r---\r");
    expect(joinNote(bare, "")).toBe(bare); // nothing typed: byte-exact
    expect(joinNote(bare, "한글")).toBe(bare + "\r\n한글");
    const closed = "﻿---\nid: X\n---\n";
    expect(editorPrefix(closed)).toBe(closed);
    expect(joinNote(closed, "body")).toBe(closed + "body");
    expect(editorPrefix("")).toBe("");
    expect(editorPrefix("﻿")).toBe("﻿");
    expect(joinNote("﻿", "x")).toBe("﻿x");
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
  return { id: sum.id, text, modifiedAt: sum.modifiedAt, rev: sum.rev };
}
const pend = (s: FakeStorage, id: string, text: string, at: number, base?: string) =>
  s.setItem(
    PENDING_PREFIX + id,
    JSON.stringify(base === undefined ? { text, at } : { text, at, base }),
  );

describe("recoverNotes", () => {
  it("restores pending text in place while the stored note is still its base rev", async () => {
    const b = new MemoryBackend();
    const s = new FakeStorage();
    const n = await seed(b, "old");
    // An "older" timestamp does not matter: the rev says nothing was stored since.
    pend(s, n.id, n.text.replace("old", "새 text\r\n"), n.modifiedAt - 1000, n.rev);
    const r = await recoverNotes(b, s);
    expect(r).toEqual({ restored: 1, copies: 0, failed: 0, live: [] });
    expect((await b.read(n.id)).text).toBe(n.text.replace("old", "새 text\r\n"));
    expect(s.length).toBe(0);
  });

  it("saves a copy when the stored note changed since the base rev, whatever the clocks say", async () => {
    const b = new MemoryBackend();
    const s = new FakeStorage();
    const n = await seed(b, "old");
    const w = await b.write(n.id, n.text.replace("old", "newer stored"), { expectedRev: n.rev });
    expect(w.rev).not.toBe(n.rev);
    // A "newer" timestamp (clock skew, another device) must not let it overwrite.
    pend(s, n.id, n.text.replace("old", "mine"), Date.now() + 3_600_000, n.rev);
    const r = await recoverNotes(b, s);
    expect(r).toEqual({ restored: 0, copies: 1, failed: 0, live: [] });
    expect((await b.read(n.id)).text).toBe(n.text.replace("old", "newer stored")); // untouched
    const all = await b.list();
    expect(all).toHaveLength(2);
    const copy = all.find((x) => x.id !== n.id)!;
    expect((await b.read(copy.id)).text.endsWith("mine")).toBe(true);
    expect(s.length).toBe(0);
  });

  it("makes no copy when the stored note has the pending body with a newer frontmatter", async () => {
    const b = new MemoryBackend();
    const s = new FakeStorage();
    const n = await seed(b, "old");
    const stamped = n.text.replace(/^updated: .*$/m, "updated: 2031-01-01T00:00:00+00:00");
    const w = await b.write(n.id, stamped, { expectedRev: n.rev }); // the leaving page's late write
    expect(w.rev).not.toBe(n.rev);
    pend(s, n.id, n.text, Date.now(), n.rev);
    const r = await recoverNotes(b, s);
    expect(r).toEqual({ restored: 0, copies: 0, failed: 0, live: [] });
    expect(await b.list()).toHaveLength(1);
    expect((await b.read(n.id)).text).toBe(stamped);
    expect(s.length).toBe(0);
  });

  it("saves a copy for a trashed note and does nothing for identical text", async () => {
    const b = new MemoryBackend();
    const s = new FakeStorage();
    const n = await seed(b, "old");
    const m = await seed(b, "same");
    await b.trash(n.id);
    pend(s, n.id, n.text.replace("old", "late edit"), n.modifiedAt + 1000, n.rev);
    pend(s, m.id, m.text, 1);
    const r = await recoverNotes(b, s);
    expect(r.copies).toBe(1);
    expect((await b.read(n.id)).text).toBe(n.text);
    expect(s.length).toBe(0);
  });

  it("saves text of a purged note as a new note; the purged id is not brought back", async () => {
    const b = new MemoryBackend();
    const s = new FakeStorage();
    const n = await seed(b, "base");
    await b.trash(n.id);
    await b.purge(n.id);
    pend(s, n.id, n.text.replace("base", "lost edit"), Date.now(), n.rev);
    const r = await recoverNotes(b, s);
    expect(r).toEqual({ restored: 0, copies: 1, failed: 0, live: [] });
    await expect(b.read(n.id)).rejects.toMatchObject({ code: "not-found" });
    const all = await b.list();
    expect(all).toHaveLength(1);
    const copy = await b.read(all[0]!.id);
    expect(copy.text.endsWith("lost edit")).toBe(true);
    expect(copy.text).toContain("Recovered:");
    expect(s.length).toBe(0);
  });

  it("saves a copy for an id that was never stored too", async () => {
    const b = new MemoryBackend();
    const s = new FakeStorage();
    const id = ulid();
    const now = new Date().toISOString();
    pend(s, id, createNoteText({ id, created: now, updated: now }, "lost"), Date.now());
    const r = await recoverNotes(b, s);
    expect(r.copies).toBe(1);
    const all = await b.list();
    expect(all.map((x) => x.id)).not.toContain(id.toUpperCase());
    expect((await b.read(all[0]!.id)).text.endsWith("lost")).toBe(true);
  });
});

describe("recoverNotes without a base rev", () => {
  it("never writes in place: the text becomes a copy", async () => {
    const b = new MemoryBackend();
    const s = new FakeStorage();
    const n = await seed(b, "old");
    pend(s, n.id, n.text.replace("old", "mine"), Date.now() + 1000);
    const r = await recoverNotes(b, s);
    expect(r).toEqual({ restored: 0, copies: 1, failed: 0, live: [] });
    expect((await b.read(n.id)).text).toBe(n.text);
  });
});

describe("copyText", () => {
  it("gives the frontmatter the body's own line ending", () => {
    const id = ulid();
    const now = "2026-01-01T00:00:00.000Z";
    const crlf = copyText(id, "a\r\nb\r\n", "T", now);
    expect(crlf.endsWith("---\r\na\r\nb\r\n")).toBe(true);
    expect(crlf.replace(/\r\n/g, "")).not.toContain("\n");
    expect(splitForEditor(crlf).body).toBe("a\r\nb\r\n");
    const lf = copyText(id, "x\ny", "T", now);
    expect(lf).not.toContain("\r");
    expect(splitForEditor(lf).body).toBe("x\ny");
    expect(splitForEditor(copyText(id, "", "T", now)).body).toBe("");
  });
});

describe("SaveScheduler base rev", () => {
  it("mirrors the base rev and refreshes it when newer text waits behind a write", async () => {
    const s = new FakeStorage();
    let rev = "r1";
    let release: () => void = () => undefined;
    const sch = new SaveScheduler({
      storage: s,
      baseOf: () => rev,
      write: () =>
        new Promise<void>((res) => {
          release = () => {
            rev = "r2";
            res();
          };
        }),
    });
    sch.schedule("A", "one");
    expect(readPending(s)[0]).toMatchObject({ text: "one", base: "r1" });
    const done = sch.flush("A");
    await new Promise((r) => setTimeout(r, 0));
    sch.schedule("A", "two"); // typed while "one" is being written
    expect(readPending(s)[0]).toMatchObject({ text: "two", base: "r1" });
    release();
    await done;
    expect(readPending(s)[0]).toMatchObject({ text: "two", base: "r2" });
    sch.dispose();
  });
});

describe("SaveScheduler.discard", () => {
  it("drops the pending text and its mirror without writing", async () => {
    const s = new FakeStorage();
    let writes = 0;
    const sch = new SaveScheduler({
      storage: s,
      write: async () => {
        writes++;
      },
    });
    sch.schedule("A", "text");
    expect(readPending(s)).toHaveLength(1);
    sch.discard("A");
    expect(readPending(s)).toHaveLength(0);
    expect(sch.hasPending("A")).toBe(false);
    await sch.flush();
    await new Promise((r) => setTimeout(r, 20));
    expect(writes).toBe(0);
    sch.dispose();
  });
});
