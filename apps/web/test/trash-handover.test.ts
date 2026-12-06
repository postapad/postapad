// Trashing a note (or a group) while another window edits it: that window is asked to hand it over first.
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryBackend, createNoteText, ulid } from "@postapad/core";
import { resetNotesForTests, startNotes, trashGroup, trashNote } from "../src/notes/store";
import { HandoverRefused } from "../src/notes/handover";
import { trashWithUndo } from "../src/notes/commands";

type Got = { ok: true; release: () => void } | { ok: false; reason: string; noteId: string };
const acquire = vi.fn<(ids: readonly string[]) => Promise<Got>>(() =>
  Promise.resolve({ ok: true, release: () => undefined }),
);
vi.mock("../src/windows/edit-lock-page", () => ({ editLocks: () => ({ acquire }) }));
const toasts: { message: string; action?: { label: string; run: () => void } }[] = [];
vi.mock("../src/shell/toast", () => ({
  showToast: (message: string, action?: { label: string; run: () => void }) =>
    void toasts.push({ message, action }),
}));

async function seed(b: MemoryBackend, group?: string) {
  const id = ulid();
  const now = new Date().toISOString();
  await b.create(
    createNoteText({ id, created: now, updated: now }, "text\n"),
    group ? { group } : {},
  );
  return id;
}

afterEach(async () => {
  acquire.mockReset();
  acquire.mockImplementation(() => Promise.resolve({ ok: true, release: () => undefined }));
  toasts.length = 0;
  await resetNotesForTests();
});

describe("trash and the note lock", () => {
  it("asks for the note first, trashes while holding it, and lets it go after", async () => {
    const b = new MemoryBackend();
    const id = await seed(b);
    await startNotes(b);
    const order: string[] = [];
    acquire.mockImplementation(() => {
      order.push("acquired");
      return Promise.resolve({ ok: true, release: () => void order.push("released") });
    });
    vi.spyOn(b, "trash").mockImplementation(async (...a) => {
      order.push("trash");
      return MemoryBackend.prototype.trash.apply(b, a);
    });
    expect(await trashNote(id)).toBe(true);
    expect(acquire).toHaveBeenCalledWith([id]);
    expect(order).toEqual(["acquired", "trash", "released"]);
    expect((await b.read(id)).trashedAt).not.toBeNull();
  });

  it("a window that cannot hand over: nothing is trashed, the notice offers Retry, and Retry tries again", async () => {
    const b = new MemoryBackend();
    const id = await seed(b);
    await startNotes(b);
    acquire.mockResolvedValueOnce({ ok: false, reason: "busy", noteId: id });
    expect(await trashNote(id)).toBe(false);
    expect((await b.read(id)).trashedAt).toBeNull();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.action?.label).toBeTruthy();
    toasts[0]!.action!.run(); // Retry: the window is free now
    await vi.waitFor(async () => expect((await b.read(id)).trashedAt).not.toBeNull());
  });

  it("the Undo toast is not shown when the note was not trashed", async () => {
    const b = new MemoryBackend();
    const id = await seed(b);
    await startNotes(b);
    acquire.mockResolvedValueOnce({ ok: false, reason: "failed", noteId: id });
    await trashWithUndo(id);
    expect(toasts).toHaveLength(1); // only the handover notice
    expect(toasts[0]!.action?.label).not.toBe("Undo");
  });

  it("a group asks for all its notes at once and trashes nothing when one window keeps its note", async () => {
    const b = new MemoryBackend();
    const one = await seed(b, "G");
    const two = await seed(b, "G");
    await startNotes(b);
    acquire.mockResolvedValueOnce({ ok: false, reason: "busy", noteId: two });
    await expect(trashGroup("G")).rejects.toBeInstanceOf(HandoverRefused);
    expect(acquire.mock.calls[0]![0].slice().sort()).toEqual([one, two].sort());
    expect((await b.read(one)).trashedAt).toBeNull();
    expect(toasts).toHaveLength(1);
    const r = await trashGroup("G");
    expect(r.notes).toHaveLength(2);
  });
});
