import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryBackend, StorageError, parseNote } from "@postapad/core";
import {
  archiveNote,
  createNote,
  getNotesState,
  getText,
  openNote,
  resetNotesForTests,
  restoreNote,
  saveText,
  selectedEntry,
  setPinned,
  setQuery,
  setSort,
  setView,
  startNotes,
  trashNote,
  unarchiveNote,
  viewCounts,
  visibleNotes,
} from "../src/notes/store";
import { getSettings } from "../src/settings";
import { resetSettingsStoreForTests } from "../src/settings/store";

beforeEach(async () => {
  resetSettingsStoreForTests();
  await startNotes(new MemoryBackend());
});
afterEach(() => resetNotesForTests());

const titles = () => visibleNotes().map((e) => e.title);

async function rename(id: string, body: string): Promise<void> {
  const { text, rev } = await getText(id);
  const s = parseNote(text).source;
  const fm = s.frontmatter!;
  await saveText(id, fm.open + fm.yaml + fm.close + body, rev);
}

describe("notes store", () => {
  it("starts empty and ready", () => {
    expect(getNotesState().ready).toBe(true);
    expect(visibleNotes()).toEqual([]);
  });

  it("creates a selected note whose title follows its first line", async () => {
    const id = await createNote();
    expect(getNotesState().selectedId).toBe(id);
    expect(selectedEntry()!.untitled).toBe(true);
    await rename(id, "# Groceries\nmilk");
    expect(titles()).toEqual(["Groceries"]);
    expect(selectedEntry()!.untitled).toBe(false);
  });

  it("searches title and body, including Korean", async () => {
    const a = await createNote();
    await rename(a, "장보기\n우유 계란");
    const b = await createNote();
    await rename(b, "Work\nreport");
    setQuery("계란");
    expect(titles()).toEqual(["장보기"]);
    setQuery("work");
    expect(titles()).toEqual(["Work"]);
    setQuery("");
    expect(visibleNotes()).toHaveLength(2);
  });

  it("delete -> trash -> restore", async () => {
    const id = await createNote();
    await rename(id, "Keep me");
    await trashNote(id);
    expect(getNotesState().selectedId).toBeNull();
    expect(visibleNotes()).toEqual([]);
    expect(viewCounts()).toEqual({ notes: 0, archive: 0, trash: 1 });
    setView("trash");
    expect(titles()).toEqual(["Keep me"]);
    await restoreNote(id);
    expect(visibleNotes()).toEqual([]);
    setView("notes");
    expect(titles()).toEqual(["Keep me"]);
  });

  it("archive/unarchive edits only the archived key", async () => {
    const id = await createNote();
    await rename(id, "Body stays");
    const before = (await getText(id)).text;
    await archiveNote(id);
    const archived = (await getText(id)).text;
    expect(archived).toContain("archived: true");
    expect(archived.replace("archived: true\n", "")).toBe(before);
    expect(visibleNotes()).toEqual([]);
    setView("archive");
    expect(titles()).toEqual(["Body stays"]);
    await unarchiveNote(id);
    expect((await getText(id)).text).toBe(before);
    expect(visibleNotes()).toEqual([]);
  });

  it("pins and persists the sort", async () => {
    const a = await createNote();
    await rename(a, "A");
    const b = await createNote();
    await rename(b, "B");
    await setPinned(a, true);
    setSort("title");
    expect(titles()).toEqual(["A", "B"]);
    await setPinned(b, true);
    await setPinned(a, false);
    expect(titles()[0]).toBe("B");
    expect(getSettings().noteSort).toBe("title");
  });

  it("follows changes made by another writer on the same store", async () => {
    const id = await createNote();
    const backend = (await import("../src/notes/store")).getBackend();
    const { text, rev } = await getText(id);
    await backend.write(id, text + "Outside edit", { expectedRev: rev });
    await new Promise((r) => setTimeout(r, 0));
    expect(titles()).toEqual(["Outside edit"]);
  });

  it("openNote of an unknown id returns null; stale saves conflict", async () => {
    expect(await openNote("01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBeNull();
    const id = await createNote();
    const { text, rev } = await getText(id);
    await saveText(id, text + "x", rev);
    await expect(saveText(id, text + "y", rev)).rejects.toBeInstanceOf(StorageError);
  });
});
