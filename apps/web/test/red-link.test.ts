import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryBackend, parseNote } from "@postapad/core";
import { resolveLink } from "../src/notes/backlinks";
import { createNoteForTitle } from "../src/notes/red-link";
import {
  allEntries,
  createNote,
  getEntry,
  getText,
  resetNotesForTests,
  selectedId,
  startNotes,
} from "../src/notes/store";
import { linkCandidates } from "../src/editor/links/app-links";
import { resetSettingsStoreForTests } from "../src/settings/store";

beforeEach(async () => {
  resetSettingsStoreForTests();
  await startNotes(new MemoryBackend());
});
afterEach(() => resetNotesForTests());

describe("red links", () => {
  it("creates one note with the title, in the given group, and the title link then resolves", async () => {
    expect(resolveLink({ kind: "title", title: "회의록" }).state).toBe("missing");
    const id = await createNoteForTitle("  회의록 ", { group: "work" });
    const e = getEntry(id);
    expect(e?.title).toBe("회의록");
    expect(e?.group).toBe("work");
    expect(selectedId()).toBe(id);
    expect(parseNote((await getText(id)).text).source.body).toBe("");
    expect(resolveLink({ kind: "title", title: "회의록" })).toMatchObject({
      state: "ok",
      keys: [id],
    });
  });

  it("makes one note for two fast calls and reuses a note that already has the title", async () => {
    const [a, b] = await Promise.all([
      createNoteForTitle("Plan", { open: false }),
      createNoteForTitle("plan", { open: false }),
    ]);
    expect(a).toBe(b);
    expect(allEntries().filter((x) => x.title === "Plan")).toHaveLength(1);
    expect(await createNoteForTitle("Plan", { open: false })).toBe(a);
    expect(allEntries()).toHaveLength(1);
  });

  it("does not open the note when asked to keep the current one", async () => {
    const keep = await createNote();
    await createNoteForTitle("Other", { open: false });
    expect(selectedId()).toBe(keep);
  });

  it("offers a create choice last when no note has the typed title", async () => {
    await createNoteForTitle("Alpha", { open: false });
    expect(linkCandidates("alpha").some((c) => c.create === true)).toBe(false);
    const items = linkCandidates("alp");
    expect(items[items.length - 1]).toMatchObject({ create: true, title: "alp" });
    expect(linkCandidates("   ").some((c) => c.create === true)).toBe(false);
  });
});
