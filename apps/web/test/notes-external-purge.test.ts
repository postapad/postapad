import { afterEach, describe, expect, it } from "vitest";
import { MemoryBackend, MemoryStore } from "@postapad/core";
import {
  createNote,
  getEntry,
  getText,
  openNote,
  resetNotesForTests,
  startNotes,
} from "../src/notes/store";
import { resetSettingsStoreForTests } from "../src/settings/store";

afterEach(() => resetNotesForTests());

// An editor that saves by "write temp, delete original, rename temp" is seen from another instance as
// the note being purged and then created again with the same id (desktop folder vaults, other programs).
describe("external purge then create of the same id", () => {
  it("drops the note while it is gone and brings it back when it is created again", async () => {
    resetSettingsStoreForTests();
    const store = new MemoryStore();
    const mine = new MemoryBackend({ store });
    const other = new MemoryBackend({ store });
    await startNotes(mine);
    const id = await createNote();
    const { text } = await getText(id);
    expect(getEntry(id)).toBeDefined();

    await other.trash(id);
    await other.purge(id);
    await expect.poll(() => getEntry(id)).toBeUndefined();
    // Reading a note that no longer exists is "not found" (null), never a thrown error.
    expect(await openNote(id)).toBeNull();

    await other.create(text);
    await expect.poll(() => getEntry(id)).toBeDefined();
    const again = await openNote(id);
    expect(again?.text).toBe(text);
  });
});
