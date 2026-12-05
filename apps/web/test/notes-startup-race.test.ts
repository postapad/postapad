import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemoryBackend,
  createNoteText,
  ulid,
  type StorageCapabilities,
  type StorageListener,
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
import { PENDING_PREFIX, type PendingStorage } from "../src/storage/save-scheduler";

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
  override watch(listener: StorageListener): Unsubscribe {
    void listener;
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
      setQuery("x"); // any index change runs the binding's check
      await vi.waitFor(() => expect(getEntry(n.id)).toBeDefined());
      await new Promise((r) => setTimeout(r, 20));
      expect(getBindingStatus().missing).toBeNull();
      expect(getNotesState().selectedId).toBe(n.id);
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
