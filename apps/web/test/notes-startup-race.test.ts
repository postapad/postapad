import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemoryBackend,
  StorageError,
  createNoteText,
  ulid,
  type StorageCapabilities,
  type Unsubscribe,
} from "@postapad/core";
import { NoteBinding, getBindingStatus } from "../src/editor/binding";
import type { EditorAdapter } from "../src/editor/adapter";
import { recoverNotes } from "../src/notes/recovery";
import { startSession } from "../src/notes/session";
import {
  getEntry,
  getNotesState,
  openNote,
  resetNotesForTests,
  setQuery,
  startNotes,
} from "../src/notes/store";
import { PENDING_PREFIX, SaveScheduler, type PendingStorage } from "../src/storage/save-scheduler";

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

/** A store whose change events never reach this tab (another page wrote), and that keeps what it is given. */
class QuietBackend extends MemoryBackend {
  /** Runs once, right before the next write: the old page's write landing late. */
  beforeWrite: (() => Promise<void>) | null = null;
  constructor() {
    super();
    (this as { capabilities: StorageCapabilities }).capabilities = Object.freeze({
      ...this.capabilities,
      persistent: true,
    });
  }
  override watch(): Unsubscribe {
    return () => undefined;
  }
  override async write(...args: Parameters<MemoryBackend["write"]>) {
    const hook = this.beforeWrite;
    this.beforeWrite = null;
    if (hook) await hook();
    return super.write(...args);
  }
}

async function seed(b: MemoryBackend, body: string) {
  const id = ulid();
  const now = new Date().toISOString();
  const text = createNoteText({ id, created: now, updated: now }, body);
  const sum = await b.create(text);
  return { id: sum.id, text, rev: sum.rev };
}

const entryOf = (id: string, text: string, base: string) =>
  JSON.stringify({ text, at: Date.now(), base });

afterEach(async () => {
  vi.unstubAllGlobals();
  await resetNotesForTests();
});

describe("startup recovery and a write that lands late", () => {
  it("does not save a copy when the old page's own write lands during recovery", async () => {
    const b = new QuietBackend();
    const s = new FakeStorage();
    const n = await seed(b, "old");
    const typed = n.text.replace("old", "typed just before the reload");
    s.setItem(PENDING_PREFIX + n.id, entryOf(n.id, typed, n.rev));
    b.beforeWrite = async () => {
      await b.write(n.id, typed, { expectedRev: n.rev }); // the closing page finishes its save
    };
    const r = await recoverNotes(b, s);
    expect(r.copies).toBe(0);
    expect(r.failed).toBe(0);
    expect(await b.list()).toHaveLength(1);
    expect((await b.read(n.id)).text).toBe(typed);
    expect(s.length).toBe(0);
  });

  it("still saves a copy when a different text landed meanwhile", async () => {
    const b = new QuietBackend();
    const s = new FakeStorage();
    const n = await seed(b, "old");
    s.setItem(PENDING_PREFIX + n.id, entryOf(n.id, n.text.replace("old", "mine"), n.rev));
    b.beforeWrite = async () => {
      await b.write(n.id, n.text.replace("old", "theirs"), { expectedRev: n.rev });
    };
    const r = await recoverNotes(b, s);
    expect(r.copies).toBe(1);
    expect((await b.read(n.id)).text.endsWith("theirs")).toBe(true);
  });

  it("restores in place when an earlier write of the old page landed after the entry's base rev", async () => {
    // The old page was writing "first" (on rev n.rev) when the user typed on; the mirror holds the longer text,
    // still based on n.rev. "first" lands before this page starts: the rev moved, but only by the page's own write.
    const b = new QuietBackend();
    const s = new FakeStorage();
    const n = await seed(b, "old");
    const first = n.text.replace("old", "first");
    const longer = n.text.replace("old", "first and more");
    s.setItem(
      PENDING_PREFIX + n.id,
      JSON.stringify({ text: longer, at: 1, base: n.rev, writing: first }),
    );
    await b.write(n.id, first, { expectedRev: n.rev });
    const r = await recoverNotes(b, s);
    expect(r).toEqual({ restored: 1, copies: 0, failed: 0, live: [] });
    expect(await b.list()).toHaveLength(1);
    expect((await b.read(n.id)).text).toBe(longer);
    expect(s.length).toBe(0);
  });

  it("restores in place when that earlier write lands while recovery runs", async () => {
    const b = new QuietBackend();
    const s = new FakeStorage();
    const n = await seed(b, "old");
    const first = n.text.replace("old", "first");
    const longer = n.text.replace("old", "first and more");
    s.setItem(
      PENDING_PREFIX + n.id,
      JSON.stringify({ text: longer, at: 1, base: n.rev, writing: first }),
    );
    b.beforeWrite = async () => {
      await b.write(n.id, first, { expectedRev: n.rev }); // lands between recovery's read and its write
    };
    const r = await recoverNotes(b, s);
    expect(r).toEqual({ restored: 1, copies: 0, failed: 0, live: [] });
    expect(await b.list()).toHaveLength(1);
    expect((await b.read(n.id)).text).toBe(longer);
  });

  it("still saves a copy when the stored text is not the old page's own write", async () => {
    for (const stored of ["someone else", "first"] as const) {
      const b = new QuietBackend();
      const s = new FakeStorage();
      const n = await seed(b, "old");
      const first = n.text.replace("old", "first");
      const longer = n.text.replace("old", "first and more");
      s.setItem(
        PENDING_PREFIX + n.id,
        JSON.stringify({ text: longer, at: 1, base: n.rev, writing: first }),
      );
      const w = await b.write(n.id, n.text.replace("old", stored), { expectedRev: n.rev });
      // "first", but in the trash: never written in place either.
      if (stored === "first") await b.trash(n.id, { expectedRev: w.rev });
      const r = await recoverNotes(b, s);
      expect(r).toEqual({ restored: 0, copies: 1, failed: 0, live: [] });
      expect((await b.read(n.id)).text).toBe(n.text.replace("old", stored));
      // The original keeps the stored text; the pending text is a new note next to it.
      expect(await b.list()).toHaveLength(stored === "first" ? 1 : 2);
    }
  });

  it("a reload in the middle of a save: the late write and the newer text end up in one note", async () => {
    // The real sequence, through the SaveScheduler: write "first" starts, more is typed, the page goes away
    // before the write returns, the write lands, the next page recovers.
    const b = new QuietBackend();
    const s = new FakeStorage();
    const n = await seed(b, "old");
    let rev = n.rev;
    let landWrite: (() => Promise<void>) | null = null;
    const written: string[] = [];
    const old = new SaveScheduler({
      storage: s,
      baseOf: () => rev,
      write: (id, text) =>
        new Promise<void>(() => {
          // The write reaches storage, but the page is gone: nothing after it runs (the promise never settles).
          landWrite = async () => {
            written.push(text);
            rev = (await b.write(id, text, { expectedRev: rev })).rev;
          };
        }),
    });
    const first = n.text.replace("old", "first");
    const longer = n.text.replace("old", "first and more");
    old.schedule(n.id, first);
    void old.flush(n.id);
    await vi.waitFor(() => expect(landWrite).not.toBeNull()); // the write of "first" is running
    old.schedule(n.id, longer);
    old.dispose(); // the page is gone; only the mirror is left
    await landWrite!(); // ...and its write lands afterwards
    expect(written).toEqual([first]);
    expect((await b.read(n.id)).rev).not.toBe(n.rev);
    const r = await recoverNotes(b, s);
    expect(r).toEqual({ restored: 1, copies: 0, failed: 0, live: [] });
    expect(await b.list()).toHaveLength(1);
    expect((await b.read(n.id)).text).toBe(longer);
    expect(s.length).toBe(0);
  });

  it("shows the note as the old page's late write left it", async () => {
    const b = new QuietBackend();
    const n = await seed(b, "old");
    await startNotes(b); // the index is built first
    expect(getEntry(n.id)?.rev).toBe(n.rev);
    const typed = n.text.replace("old", "late");
    const store = new FakeStorage();
    store.setItem(PENDING_PREFIX + n.id, entryOf(n.id, typed, n.rev));
    vi.stubGlobal("localStorage", store);
    // The write lands after the index was built; no change event reaches this tab for it.
    const w = await b.write(n.id, typed, { expectedRev: n.rev });
    expect(getEntry(n.id)?.rev).toBe(n.rev);
    await startSession();
    expect(getEntry(n.id)?.rev).toBe(w.rev);
    expect(store.length).toBe(0);
  });
});

function fakeEditor(): EditorAdapter {
  let value = "";
  return new Proxy({} as EditorAdapter, {
    get(_t, prop) {
      if (prop === "getValue") return () => value;
      if (prop === "setValue") return (v: string) => void (value = v);
      if (prop === "isComposing") return () => false;
      if (prop === "hasFocus") return () => false;
      if (prop === "commitComposition") return () => Promise.resolve();
      if (typeof prop === "string" && prop.startsWith("on")) return () => () => undefined;
      return () => undefined;
    },
  });
}

describe("the missing-note notice", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  it("is not shown for a note the index does not list yet but storage has", async () => {
    const b = new QuietBackend();
    await startNotes(b);
    const binding = new NoteBinding(fakeEditor());
    try {
      const n = await seed(b, "stored by another page"); // not in the index: no event arrived
      expect(getEntry(n.id)).toBeUndefined();
      await openNote(n.id);
      await vi.waitFor(() => expect(getBindingStatus().id).toBe(n.id));
      await vi.waitFor(() => expect(getBindingStatus().readOnly).not.toBe("loading")); // the note is shown
      setQuery("x"); // any index change runs the binding's check
      await vi.waitFor(() => expect(getEntry(n.id)).toBeDefined());
      await new Promise((r) => setTimeout(r, 20));
      expect(getBindingStatus().missing).toBeNull();
      expect(getNotesState().selectedId).toBe(n.id);
    } finally {
      binding.dispose();
    }
  });

  it("checks once per index change and stops, also while the note cannot be read", async () => {
    const b = new QuietBackend();
    await startNotes(b);
    const binding = new NoteBinding(fakeEditor());
    try {
      const n = await seed(b, "stored by another page");
      await openNote(n.id);
      await vi.waitFor(() => expect(getBindingStatus().id).toBe(n.id));
      await vi.waitFor(() => expect(getBindingStatus().readOnly).not.toBe("loading")); // the note is shown
      let reads = 0;
      const read = b.read.bind(b);
      b.read = async (id) => {
        reads++;
        throw new StorageError("unavailable", `cannot read ${id} now`);
      };
      setQuery("x");
      await new Promise((r) => setTimeout(r, 50));
      expect(reads).toBeGreaterThan(0);
      expect(reads).toBeLessThanOrEqual(2); // the direct read and the index refresh, not a loop
      expect(getBindingStatus().missing).toBeNull(); // a failed read never declares a note missing
      b.read = read;
    } finally {
      binding.dispose();
    }
  });

  it("is shown once a direct read confirms the note is gone", async () => {
    const b = new QuietBackend();
    const n = await seed(b, "to be purged");
    await startNotes(b);
    const binding = new NoteBinding(fakeEditor());
    try {
      await openNote(n.id);
      await vi.waitFor(() => expect(getBindingStatus().id).toBe(n.id));
      await vi.waitFor(() => expect(getBindingStatus().readOnly).not.toBe("loading")); // the note is shown
      await b.trash(n.id);
      await b.purge(n.id);
      setQuery("x");
      // The index still lists it, so nothing is declared yet.
      expect(getBindingStatus().missing).toBeNull();
      const { refreshNote } = await import("../src/notes/store");
      await refreshNote(n.id); // the index drops it
      await vi.waitFor(() => expect(getBindingStatus().missing).toBe("notice"));
    } finally {
      binding.dispose();
    }
  });
});
