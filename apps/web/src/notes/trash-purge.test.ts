import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryBackend } from "@postapad/core";
import {
  PurgeStopped,
  getEntry,
  purgeTrashedNotes,
  resetNotesForTests,
  setGroupFilter,
  startNotes,
  trashNote,
  trashedIds,
  visibleNotes,
} from "./store";

let backend: MemoryBackend;
let seq = 0;
const text = (body: string): string =>
  `---
id: 01HZX00000000000000000${String(++seq).padStart(4, "0").toUpperCase()}
---
${body}
`;
beforeEach(() => {
  backend = new MemoryBackend();
});
afterEach(async () => {
  await resetNotesForTests();
});

describe("group filter", () => {
  it("shows only notes without a group for the empty path", async () => {
    const loose = await backend.create(text("loose"));
    await backend.create(text("in a group"), { group: "work" });
    await startNotes(backend);
    setGroupFilter("");
    expect(visibleNotes().map((e) => e.id)).toEqual([loose.id]);
    setGroupFilter("work");
    expect(visibleNotes()).toHaveLength(1);
    setGroupFilter(null);
    expect(visibleNotes()).toHaveLength(2);
  });
});

describe("purgeTrashedNotes", () => {
  it("deletes trashed notes for good and keeps the rest", async () => {
    const a = await backend.create(text("a"));
    const b = await backend.create(text("b"));
    const c = await backend.create(text("c"));
    await startNotes(backend);
    await trashNote(a.id);
    await trashNote(b.id);
    expect(trashedIds().sort()).toEqual([a.id, b.id].sort());
    expect(await purgeTrashedNotes([a.id])).toBe(1);
    await expect(backend.read(a.id)).rejects.toMatchObject({ code: "not-found" });
    expect(getEntry(a.id)).toBeUndefined();
    expect(trashedIds()).toEqual([b.id]);
    expect(await backend.read(c.id)).toBeTruthy();
  });

  it("never deletes a note that is not in the trash", async () => {
    const live = await backend.create(text("live"));
    await startNotes(backend);
    expect(await purgeTrashedNotes([live.id])).toBe(0);
    expect(await backend.read(live.id)).toBeTruthy();
  });

  it("skips a note restored elsewhere meanwhile and keeps going", async () => {
    const a = await backend.create(text("a"));
    const b = await backend.create(text("b"));
    await startNotes(backend);
    await trashNote(a.id);
    await trashNote(b.id);
    const purge = backend.purge.bind(backend);
    // Another tab restores `a` just before this tab deletes it.
    backend.purge = async (id, o) => {
      if (id === a.id) await backend.restore(a.id);
      return purge(id, o);
    };
    expect(await purgeTrashedNotes([a.id, b.id])).toBe(1);
    expect(await backend.read(a.id)).toBeTruthy();
    expect(getEntry(a.id)?.trashedAt).toBeNull();
    expect(trashedIds()).toEqual([]);
  });

  it("on an error reports how many were deleted and updates the list", async () => {
    const a = await backend.create(text("a"));
    const b = await backend.create(text("b"));
    await startNotes(backend);
    await trashNote(a.id);
    await trashNote(b.id);
    const purge = backend.purge.bind(backend);
    backend.purge = (id, o) => (id === b.id ? Promise.reject(new Error("disk")) : purge(id, o));
    const err: unknown = await purgeTrashedNotes([a.id, b.id]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PurgeStopped);
    expect((err as PurgeStopped).deleted).toBe(1);
    expect(getEntry(a.id)).toBeUndefined();
    expect(trashedIds()).toEqual([b.id]);
  });
});
