// The editor binding as the holder of a note's edit lock: what it answers when another window asks for the note.
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryBackend, StorageError, createNoteText, ulid } from "@postapad/core";
import { NoteBinding, getBindingStatus } from "../src/editor/binding";
import type { EditorAdapter } from "../src/editor/adapter";
import { openNote, resetNotesForTests, startNotes } from "../src/notes/store";
import { editLocks } from "../src/windows/edit-lock-page";
import type { YieldHook, YieldJob } from "../src/windows/edit-lock";

function fakeEditor(opts: { composing?: () => boolean; commit?: () => Promise<void> } = {}) {
  let value = "";
  let change: (v: string) => void = () => undefined;
  const readOnly: boolean[] = [];
  const editor = new Proxy({} as EditorAdapter, {
    get(_t, prop) {
      if (prop === "getValue") return () => value;
      if (prop === "setValue") return (v: string) => void (value = v);
      if (prop === "setReadOnly") return (on: boolean) => void readOnly.push(on);
      if (prop === "isComposing") return opts.composing ?? (() => false);
      if (prop === "hasFocus") return () => false;
      if (prop === "commitComposition") return opts.commit ?? (() => Promise.resolve());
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
    readOnly,
    type(next: (v: string) => string) {
      value = next(value);
      change(value);
    },
  };
}

/** The hand-over job the binding registered for `id` (as the lock module would run it). */
function jobFor(id: string): YieldJob {
  const hooks = (editLocks() as unknown as { hooks: Set<YieldHook> }).hooks;
  const jobs = [...hooks].map((h) => h(id)).filter((j) => j !== null);
  expect(jobs).toHaveLength(1);
  return jobs[0]!;
}

async function shownNote(b: MemoryBackend, ed: ReturnType<typeof fakeEditor>) {
  const id = ulid();
  const now = new Date().toISOString();
  await b.create(createNoteText({ id, created: now, updated: now }, "stored\n"));
  await startNotes(b);
  const binding = new NoteBinding(ed.editor);
  await openNote(id);
  await vi.waitFor(() => expect(getBindingStatus().id).toBe(id));
  await vi.waitFor(() => expect(ed.editor.getValue()).toContain("stored")); // loaded and shown
  return { id, binding };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await resetNotesForTests();
});

describe("handing a note over from the editor", () => {
  it("a write that fails (storage error) is not reported as stored: the hand over is refused", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const b = new MemoryBackend();
    const ed = fakeEditor();
    const { id, binding } = await shownNote(b, ed);
    try {
      vi.spyOn(b, "write").mockRejectedValue(new StorageError("unavailable", "disk"));
      ed.type((v) => v + "unsaved text");
      const job = jobFor(id);
      expect(job.busy).toBe(true); // unsaved text: the requester is told to wait
      await job.settle();
      await expect(job.write()).rejects.toThrow();
    } finally {
      binding.dispose();
    }
  });

  it("a conflict keeps the note with the holder too", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const b = new MemoryBackend();
    const ed = fakeEditor();
    const { id, binding } = await shownNote(b, ed);
    try {
      vi.spyOn(b, "write").mockRejectedValue(new StorageError("conflict", "changed"));
      ed.type((v) => v + "mine");
      await expect(jobFor(id).write()).rejects.toThrow();
    } finally {
      binding.dispose();
    }
  });

  it("a stored write hands over", async () => {
    const b = new MemoryBackend();
    const ed = fakeEditor();
    const { id, binding } = await shownNote(b, ed);
    try {
      ed.type((v) => v + "typed");
      const job = jobFor(id);
      await job.settle();
      await job.write();
      expect((await b.read(id)).text).toContain("typed");
    } finally {
      binding.dispose();
    }
  });

  it("an IME composition is committed before the text is written, never cut off", async () => {
    const b = new MemoryBackend();
    let composing = true;
    let typeRest: () => void = () => undefined;
    const ed = fakeEditor({
      composing: () => composing,
      commit: async () => {
        await Promise.resolve();
        typeRest(); // compositionend: the syllable lands in the text
        composing = false;
      },
    });
    const { id, binding } = await shownNote(b, ed);
    try {
      ed.type((v) => v + "한");
      typeRest = () => ed.type((v) => v + "글");
      const job = jobFor(id);
      expect(job.busy).toBe(true);
      await job.settle();
      await job.write();
      expect((await b.read(id)).text).toContain("한글");
    } finally {
      binding.dispose();
    }
  });
});
