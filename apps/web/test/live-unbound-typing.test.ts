// Text typed while a note is live in this window but the editor is not bound to a live document yet (a hub that is
// still starting, fails to start, or a window that stops waiting for one): the binding ignores such edits while the
// note is live, so it must save them itself once nothing else will carry them.
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryBackend, createNoteText, ulid } from "@postapad/core";
import { NoteBinding, getBindingStatus, setLiveNote, setLocalGuest } from "../src/editor/binding";
import type { EditorAdapter } from "../src/editor/adapter";
import {
  getEntry,
  openNote,
  refreshNote,
  resetNotesForTests,
  startNotes,
} from "../src/notes/store";
import { editLocks } from "../src/windows/edit-lock-page";
import type { YieldHook, YieldJob } from "../src/windows/edit-lock";

function fakeEditor(collab: () => boolean = () => false) {
  let value = "";
  let change: (v: string) => void = () => undefined;
  const editor = new Proxy({} as EditorAdapter, {
    get(_t, prop) {
      if (prop === "getValue") return () => value;
      if (prop === "setValue") return (v: string) => void (value = v);
      if (prop === "hasCollab") return collab;
      if (prop === "isComposing" || prop === "hasFocus") return () => false;
      if (prop === "commitComposition") return () => Promise.resolve();
      if (prop === "onChange")
        return (fn: (v: string) => void) => {
          change = fn;
          return () => undefined;
        };
      if (typeof prop === "string" && prop.startsWith("on")) return () => () => undefined;
      return () => undefined;
    },
  });
  return {
    editor,
    type(next: (v: string) => string) {
      value = next(value);
      change(value);
    },
  };
}

async function seed(b: MemoryBackend, body: string): Promise<string> {
  const id = ulid();
  const now = new Date().toISOString();
  await b.create(createNoteText({ id, created: now, updated: now }, body));
  return id;
}

async function show(id: string, ed: ReturnType<typeof fakeEditor>, body: string) {
  await openNote(id);
  await vi.waitFor(() => expect(getBindingStatus().id).toBe(id));
  await vi.waitFor(() => expect(ed.editor.getValue()).toContain(body)); // loaded and shown
}

/** The hand-over job of the shown note: `busy` while it has unsaved text or a write running. */
function jobFor(id: string): YieldJob {
  const hooks = (editLocks() as unknown as { hooks: Set<YieldHook> }).hooks;
  return [...hooks].map((h) => h(id)).find((j) => j !== null)!;
}

const live: string[] = [];
const guests: string[] = [];
function goLive(id: string): void {
  live.push(id);
  setLiveNote(id, true);
}

afterEach(async () => {
  for (const id of guests.splice(0)) setLocalGuest(id, false);
  for (const id of live.splice(0)) setLiveNote(id, false);
  vi.restoreAllMocks();
  await resetNotesForTests();
});

describe("typing while a note is live but not bound to a live document", () => {
  it("a hub that does not start: what was typed meanwhile is saved without another keystroke", async () => {
    const b = new MemoryBackend();
    const id = await seed(b, "stored\n");
    await startNotes(b);
    const ed = fakeEditor();
    const binding = new NoteBinding(ed.editor);
    try {
      await show(id, ed, "stored");
      goLive(id); // the hub starts: the editor stops saving the note on its own
      ed.type((v) => v + "typed while starting");
      await binding.flush();
      expect((await b.read(id)).text).not.toContain("typed while starting"); // a live note is the hub's to write
      setLiveNote(id, false); // the hub failed to start
      await binding.flush();
      expect((await b.read(id)).text).toContain("stored\ntyped while starting");
    } finally {
      binding.dispose();
    }
  });

  it("a newer stored text that came meanwhile is never loaded over what was typed: both are kept", async () => {
    const b = new MemoryBackend();
    const id = await seed(b, "stored\n");
    await startNotes(b);
    const ed = fakeEditor();
    const binding = new NoteBinding(ed.editor);
    try {
      await show(id, ed, "stored");
      goLive(id); // e.g. a guest waiting for a host, then Take over before the "solo" answer came
      ed.type((v) => v + "mine");
      const cur = await b.read(id);
      await b.write(id, cur.text.replace("stored", "theirs"), { expectedRev: cur.rev });
      await refreshNote(id);
      setLiveNote(id, false);
      await binding.flush();
      expect(ed.editor.getValue()).toContain("stored\nmine"); // not replaced by the stored text
      expect(getBindingStatus().conflict?.mineBody).toBe("stored\nmine");
      expect((await b.read(id)).text).toContain("theirs"); // never overwritten
    } finally {
      binding.dispose();
    }
  });

  it("text the hub already stored as it is: taken as the base, not written again", async () => {
    const b = new MemoryBackend();
    const id = await seed(b, "stored\n");
    await startNotes(b);
    const ed = fakeEditor();
    const binding = new NoteBinding(ed.editor);
    try {
      await show(id, ed, "stored");
      goLive(id);
      ed.type((v) => v + "shared");
      const cur = await b.read(id);
      const stored = await b.write(id, ed.editor.getValue(), { expectedRev: cur.rev }); // the hub wrote it
      await refreshNote(id);
      setLiveNote(id, false); // a live share ended without handing its last write back
      await vi.waitFor(() => expect(jobFor(id).busy).toBe(false));
      expect(getBindingStatus().conflict).toBeNull();
      expect((await b.read(id)).rev).toBe(stored.rev);
      expect(getEntry(id)?.rev).toBe(stored.rev);
    } finally {
      binding.dispose();
    }
  });

  it("switching notes while the hub starts: what was typed in the gap is saved into its note", async () => {
    const b = new MemoryBackend();
    const id = await seed(b, "first\n");
    const other = await seed(b, "second\n");
    await startNotes(b);
    const ed = fakeEditor();
    const binding = new NoteBinding(ed.editor);
    try {
      await show(id, ed, "first");
      goLive(id);
      ed.type((v) => v + "typed in the gap");
      await show(other, ed, "second");
      await binding.flush(); // every pending write, the left note's too
      expect((await b.read(id)).text).toContain("first\ntyped in the gap");
      expect(ed.editor.getValue()).not.toContain("typed in the gap");
    } finally {
      binding.dispose();
    }
  });

  it("switching notes once the editor is bound to the live document: the session has the text, no save", async () => {
    const b = new MemoryBackend();
    const id = await seed(b, "first\n");
    const other = await seed(b, "second\n");
    await startNotes(b);
    let bound = false;
    const ed = fakeEditor(() => bound);
    const binding = new NoteBinding(ed.editor);
    try {
      await show(id, ed, "first");
      const before = (await b.read(id)).rev;
      goLive(id);
      bound = true; // the hub is up and the editor shows its document
      ed.type((v) => v + "typed live");
      await show(other, ed, "second");
      await binding.flush();
      expect((await b.read(id)).rev).toBe(before); // written by the hub, never by the binding
    } finally {
      binding.dispose();
    }
  });

  it("a window that does not hold the note when it stops being live saves nothing (a guest's text is its mirror's)", async () => {
    const b = new MemoryBackend();
    const id = await seed(b, "stored\n");
    await startNotes(b);
    const ed = fakeEditor();
    const binding = new NoteBinding(ed.editor);
    try {
      await show(id, ed, "stored");
      const before = (await b.read(id)).rev;
      goLive(id);
      ed.type((v) => v + "typed as a guest");
      const state = vi.spyOn(editLocks(), "state").mockReturnValue("elsewhere");
      setLiveNote(id, false);
      state.mockRestore();
      setLiveNote(id, true); // the next live events ask nothing again: the dropped text was looked at once
      setLiveNote(id, false);
      await binding.flush();
      expect((await b.read(id)).rev).toBe(before);
    } finally {
      binding.dispose();
    }
  });

  it("switching notes as a local guest (being promoted, editor not bound yet): no save on its old base", async () => {
    const b = new MemoryBackend();
    const id = await seed(b, "first\n");
    const other = await seed(b, "second\n");
    await startNotes(b);
    const ed = fakeEditor();
    const binding = new NoteBinding(ed.editor);
    try {
      await show(id, ed, "first");
      const before = (await b.read(id)).rev;
      goLive(id);
      guests.push(id);
      setLocalGuest(id, true);
      ed.type((v) => v + "guest text");
      await show(other, ed, "second");
      await binding.flush();
      expect((await b.read(id)).rev).toBe(before);
    } finally {
      binding.dispose();
    }
  });

  it("text already moved to a copy of a trashed note is not saved again by later live events", async () => {
    const b = new MemoryBackend();
    const id = await seed(b, "stored\n");
    const other = await seed(b, "other\n");
    await b.trash(id);
    await startNotes(b);
    const ed = fakeEditor();
    const binding = new NoteBinding(ed.editor);
    try {
      await show(id, ed, "stored");
      ed.type((v) => v + "typed after trash");
      await binding.flush();
      await vi.waitFor(() => expect(getBindingStatus().copiedAs).not.toBeNull());
      const notes = (await b.list()).length;
      for (let i = 0; i < 3; i++) {
        goLive(other); // live events of another note (a share elsewhere starts and ends)
        setLiveNote(other, false);
      }
      await binding.flush();
      expect((await b.list()).length).toBe(notes); // one copy, never another
      expect((await b.read(id)).text).not.toContain("typed after trash");
    } finally {
      binding.dispose();
    }
  });
});
