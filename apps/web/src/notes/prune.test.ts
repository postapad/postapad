import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryBackend, createNoteText } from "@postapad/core";
import {
  decidePrune,
  liveFacts,
  pruneNote,
  sweepEmptyNotes,
  trackNewNote,
  type PruneFacts,
} from "./prune";
import {
  createNote,
  getEntry,
  getNotesState,
  resetNotesForTests,
  saveText,
  startNotes,
  subscribeNotes,
  trashedIds,
} from "./store";

const ID = "01HZX0000000000000000000A1";
const CREATED = "2026-12-12T10:00:00+09:00";
const fresh = (body = ""): string =>
  createNoteText({ id: ID as never, created: CREATED, updated: CREATED }, body);

/** Facts of a note nothing has happened to; each test changes what it is about. */
function facts(over: Partial<PruneFacts> = {}, text = fresh(), rev = "r1"): PruneFacts {
  return {
    read: async () => ({ text, rev, trashed: false }),
    hasAttachments: async () => false,
    history: async () => "none",
    linked: () => "no",
    editedElsewhere: async () => false,
    ...over,
  };
}

describe("decidePrune", () => {
  it("deletes only a note whose bytes are what was created and that has nothing around it", async () => {
    expect(await decidePrune(facts(), ID, "r1")).toBe("delete");
  });
  it("trashes (never deletes) a note whose rev changed but that still has no content", async () => {
    expect(await decidePrune(facts({}, fresh("  \n"), "r2"), ID, "r1")).toBe("trash");
  });
  it("trashes (never deletes) a note whose only history is blank snapshots", async () => {
    expect(await decidePrune(facts({ history: async () => "blank" }), ID, "r1")).toBe("trash");
  });
  it("keeps a note with any text, a title, a topic, or an unknown key", async () => {
    for (const text of [
      fresh("a"),
      fresh("\n\n x"),
      `---\nid: ${ID}\ntitle: T\n---\n`,
      `---\nid: ${ID}\ntopics: [t]\n---\n`,
      `---\nid: ${ID}\nfoo: 1\n---\n`,
      "just text",
    ]) {
      expect(await decidePrune(facts({}, text, "r2"), ID, "r1")).toBe("keep");
      expect(await decidePrune(facts({}, text, "r1"), ID, "r1")).toBe("keep");
    }
  });
  it("keeps a note with history that has content", async () => {
    expect(await decidePrune(facts({ history: async () => "content" }), ID, "r1")).toBe("keep");
  });
  it("keeps a note with an attachment", async () => {
    expect(await decidePrune(facts({ hasAttachments: async () => true }), ID, "r1")).toBe("keep");
  });
  it("keeps a note something links to, and when the links are not known yet", async () => {
    expect(await decidePrune(facts({ linked: () => "yes" }), ID, "r1")).toBe("keep");
    expect(await decidePrune(facts({ linked: () => "unknown" }), ID, "r1")).toBe("keep");
  });
  it("keeps a note another window edits", async () => {
    expect(await decidePrune(facts({ editedElsewhere: async () => true }), ID, "r1")).toBe("keep");
  });
  it("keeps a note that is gone, in the trash, or whose facts cannot be read", async () => {
    expect(await decidePrune(facts({ read: async () => null }), ID, "r1")).toBe("keep");
    expect(
      await decidePrune(
        facts({ read: async () => ({ text: fresh(), rev: "r1", trashed: true }) }),
        ID,
        "r1",
      ),
    ).toBe("keep");
    for (const k of ["read", "hasAttachments", "history", "editedElsewhere"] as const) {
      const f = facts({ [k]: async () => Promise.reject(new Error("boom")) });
      expect(await decidePrune(f, ID, "r1")).toBe("keep");
    }
    expect(
      await decidePrune(
        facts({
          linked: () => {
            throw new Error("boom");
          },
        }),
        ID,
        "r1",
      ),
    ).toBe("keep");
  });
});

const noRepo = async (): Promise<"none"> => "none";

describe("pruning in the store", () => {
  let backend: MemoryBackend;
  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    backend = new MemoryBackend();
    await startNotes(backend);
    // The link index is complete once the background read of all texts finished.
    if (!getNotesState().indexed) {
      await new Promise<void>((resolve) => {
        const off = subscribeNotes(() => {
          if (getNotesState().indexed) {
            off();
            resolve();
          }
        });
      });
    }
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await resetNotesForTests();
  });

  const gone = async (id: string): Promise<boolean> =>
    backend.read(id).then(
      () => false,
      (e: unknown) => (e as { code?: string }).code === "not-found",
    );

  async function newNote(): Promise<{ id: string; rev: string }> {
    const id = await createNote();
    trackNewNote(id);
    return { id, rev: getEntry(id)?.rev ?? "" };
  }
  const prune = (n: { id: string; rev: string }) =>
    pruneNote(n.id, n.rev, liveFacts(backend, noRepo), () => false);

  it("deletes a new note nobody touched, for good", async () => {
    const n = await newNote();
    expect(await prune(n)).toBe("delete");
    expect(await gone(n.id)).toBe(true);
    expect(getEntry(n.id)).toBeUndefined();
    expect(trashedIds()).toEqual([]);
  });

  it("moves a note with only whitespace typed to the trash", async () => {
    const n = await newNote();
    const cur = await backend.read(n.id);
    await saveText(n.id, cur.text + "  \n\n", cur.rev);
    expect(await prune(n)).toBe("trash");
    expect(trashedIds()).toEqual([n.id]);
    expect((await backend.read(n.id)).trashedAt).not.toBeNull();
  });

  it("keeps a note with text, also when the text was deleted again but a snapshot kept it", async () => {
    const typed = await newNote();
    const a = await backend.read(typed.id);
    await saveText(typed.id, a.text + "hello", a.rev);
    expect(await prune(typed)).toBe("keep");

    const erased = await newNote();
    const b = await backend.read(erased.id);
    const rev2 = await saveText(erased.id, b.text + "a", b.rev);
    await backend.saveRevision(erased.id);
    await saveText(erased.id, b.text, rev2); // the text is gone, the snapshot with "a" is not
    expect(await prune(erased)).toBe("keep");
    expect(await backend.read(erased.id)).toBeTruthy();
    expect(trashedIds()).toEqual([]);
  });

  it("trashes a note whose text was typed and deleted when no snapshot was taken", async () => {
    const n = await newNote();
    const b = await backend.read(n.id);
    const rev2 = await saveText(n.id, b.text + "a", b.rev);
    await saveText(n.id, b.text, rev2);
    expect(await prune(n)).toBe("trash");
    expect(trashedIds()).toEqual([n.id]);
  });

  it("keeps a note with an attachment", async () => {
    const n = await newNote();
    await backend.putBlob(n.id, "x.txt", new Uint8Array([120]), { type: "text/plain" });
    expect(await prune(n)).toBe("keep");
    expect(await backend.read(n.id)).toBeTruthy();
    expect(trashedIds()).toEqual([]);
  });

  it("keeps a note another note links to or embeds", async () => {
    const n = await newNote();
    const other = await createNote(`see [[${n.id}]]\n`, { open: false });
    expect(getNotesState().indexed).toBe(true);
    expect(await prune(n)).toBe("keep");
    await saveText(other, (await backend.read(other)).text.replace(`[[${n.id}]]`, `![[${n.id}]]`));
    expect(await prune(n)).toBe("keep");
    expect(await backend.read(n.id)).toBeTruthy();
  });

  it("keeps a note given a title or a topic", async () => {
    const n = await newNote();
    const cur = await backend.read(n.id);
    await saveText(n.id, cur.text.replace("---\n", `---\ntitle: Plan\n`), cur.rev);
    expect(await prune(n)).toBe("keep");
  });

  it("keeps a note the user came back to while it was being judged", async () => {
    const n = await newNote();
    expect(await pruneNote(n.id, n.rev, liveFacts(backend, noRepo), () => true)).toBe("keep");
    expect(await backend.read(n.id)).toBeTruthy();
    expect((await backend.read(n.id)).trashedAt).toBeNull();
    const w = await newNote();
    const cur = await backend.read(w.id);
    await saveText(w.id, cur.text + "  \n", cur.rev);
    expect(await pruneNote(w.id, w.rev, liveFacts(backend, noRepo), () => true)).toBe("keep");
    expect((await backend.read(w.id)).trashedAt).toBeNull();
  });

  it("puts a note back when the user returns between the trash step and the delete", async () => {
    const n = await newNote();
    let calls = 0;
    const out = await pruneNote(n.id, n.rev, liveFacts(backend, noRepo), () => ++calls > 1);
    expect(out).toBe("keep");
    expect(calls).toBeGreaterThan(1);
    const rec = await backend.read(n.id);
    expect(rec.trashedAt).toBeNull();
    expect(getEntry(n.id)?.trashedAt).toBeNull();
  });

  it("keeps a note whose rev changed under the decision (another write wins)", async () => {
    const n = await newNote();
    const cur = await backend.read(n.id);
    const facts = liveFacts(backend, noRepo);
    const inner = facts.history.bind(facts);
    // A write lands between the checks and the delete.
    facts.history = async (id) => {
      const r = await inner(id);
      await backend.write(id, cur.text + "late text", { expectedRev: cur.rev });
      return r;
    };
    expect(await pruneNote(n.id, n.rev, facts)).toBe("keep");
    expect((await backend.read(n.id)).text).toContain("late text");
    expect(trashedIds()).toEqual([]);
  });

  describe("sweep", () => {
    const blank = async (): Promise<string> => createNote("", { open: false });
    const sweep = () => sweepEmptyNotes({ facts: liveFacts(backend, noRepo) });

    it("moves blank notes to the trash, never deletes them, and keeps everything else", async () => {
      const empty = await blank();
      const withText = await createNote("hello\n", { open: false });
      const withFile = await blank();
      await backend.putBlob(withFile, "x.txt", new Uint8Array([120]), { type: "text/plain" });
      const linked = await blank();
      await createNote(`see [[${linked}]]\n`, { open: false });
      const titled = await createNote("", { open: false, title: "Plan" });
      const moved = await sweep();
      expect(moved).toEqual([empty]);
      expect((await backend.read(empty)).trashedAt).not.toBeNull();
      for (const id of [withText, withFile, linked, titled])
        expect((await backend.read(id)).trashedAt).toBeNull();
    });

    it("keeps a blank note that has a snapshot with text", async () => {
      const id = await blank();
      const a = await backend.read(id);
      const rev2 = await saveText(id, a.text + "a", a.rev);
      await backend.saveRevision(id);
      await saveText(id, a.text, rev2);
      expect(await sweep()).toEqual([]);
      expect((await backend.read(id)).trashedAt).toBeNull();
    });

    it("skips the open note and notes edited lately when asked", async () => {
      const open = await createNote(); // selected
      const fresh = await blank();
      expect(await sweepEmptyNotes({ facts: liveFacts(backend), minAgeMs: 600_000 })).toEqual([]);
      expect(await sweep()).toEqual([fresh]);
      expect((await backend.read(open)).trashedAt).toBeNull();
    });

    it("leaves a note alone that the Trash already holds, and is safe to run twice", async () => {
      const id = await blank();
      expect(await sweep()).toEqual([id]);
      expect(await sweep()).toEqual([]);
    });
  });
});

describe("history facts with a git repository", () => {
  const backend = { capabilities: { revisions: false } } as unknown as MemoryBackend;
  it("counts a commit with content as history", async () => {
    expect(await liveFacts(backend, async () => "content").history("x")).toBe("content");
  });
  it("counts blank commits as blank history and none as none", async () => {
    expect(await liveFacts(backend, async () => "blank").history("x")).toBe("blank");
    expect(await liveFacts(backend, async () => "none").history("x")).toBe("none");
  });
  it("keeps the note when the repository cannot be read", async () => {
    const live = liveFacts(backend, async () => {
      throw new Error("offline");
    });
    const f = facts({ history: (id) => live.history(id) });
    expect(await decidePrune(f, ID, "r1")).toBe("keep");
  });
});
