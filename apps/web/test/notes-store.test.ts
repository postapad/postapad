import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryBackend, StorageError, createNoteText, parseNote, ulid } from "@postapad/core";
import {
  archiveNote,
  createNote,
  getEntry,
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

// A metadata change also sets `updated`; every other byte stays as it was.
const withoutUpdated = (text: string) => text.replace(/^updated: .*\n/m, "");
const updatedOf = (text: string) => /^updated: (.*)$/m.exec(text)?.[1] ?? "";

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
    expect(withoutUpdated(archived.replace("archived: true\n", ""))).toBe(withoutUpdated(before));
    expect(updatedOf(archived)).not.toBe("");
    expect(visibleNotes()).toEqual([]);
    setView("archive");
    expect(titles()).toEqual(["Body stays"]);
    await unarchiveNote(id);
    expect(withoutUpdated((await getText(id)).text)).toBe(withoutUpdated(before));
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

describe("loading a vault", () => {
  it("lists from summaries first, then indexes the texts for search in the background", async () => {
    await resetNotesForTests();
    const backend = new MemoryBackend();
    const ids: string[] = [];
    for (let i = 0; i < 1200; i++) {
      const id = ulid();
      ids.push(id);
      const body = `# Note ${i}\n\nbody tok${i}x\n`;
      await backend.create(
        createNoteText(
          { id, created: "2026-01-01T00:00:00Z", updated: "2026-01-01T00:00:00Z" },
          body,
        ),
      );
    }
    const reads: number[] = [];
    const readMany = backend.readMany.bind(backend);
    backend.readMany = async (list) => {
      reads.push(list.length);
      return readMany(list);
    };
    await startNotes(backend);
    // The list is complete at once, built from summaries alone.
    expect(getNotesState().ready).toBe(true);
    expect(visibleNotes()).toHaveLength(1200);
    expect(getEntry(ids[5]!)!.title).toBe("Note 5");
    // While texts are read, a search matches titles only.
    setQuery("note 7");
    expect(visibleNotes().map((e) => e.title)).toContain("Note 7");
    setQuery("tok7x");
    if (!getNotesState().indexed) expect(visibleNotes()).toEqual([]);
    await vi.waitFor(() => expect(getNotesState().indexed).toBe(true));
    expect(visibleNotes().map((e) => e.title)).toEqual(["Note 7"]);
    // In chunks, never one read per note.
    expect(reads.reduce((a, b) => a + b, 0)).toBe(1200);
    expect(Math.max(...reads)).toBeLessThanOrEqual(500);
  });
});

describe("notes store: bursts", () => {
  it("lists every note of a burst even when the backend refuses more than 256 reads in flight", async () => {
    class Busy extends MemoryBackend {
      inFlight = 0;
      override async read(id: string) {
        if (this.inFlight >= 256)
          throw new StorageError("unavailable", "too many requests in flight");
        this.inFlight++;
        try {
          await new Promise((r) => setTimeout(r, 1));
          return await super.read(id);
        } finally {
          this.inFlight--;
        }
      }
    }
    await resetNotesForTests();
    resetSettingsStoreForTests();
    const b = new Busy();
    await startNotes(b);
    const ids = await Promise.all(
      Array.from({ length: 600 }, (_, i) =>
        b
          .create(
            createNoteText(
              { id: ulid(), created: "2026-01-01T00:00:00Z", updated: "2026-01-01T00:00:00Z" },
              `n${i}`,
            ),
          )
          .then((s) => s.id),
      ),
    );
    await vi.waitFor(() => expect(visibleNotes().length).toBe(ids.length), { timeout: 10_000 });
  });
});
