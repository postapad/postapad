import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryBackend, createNoteText, parseNote, ulid } from "@postapad/core";
import { backlinksOf } from "../src/notes/backlinks";
import {
  createNote,
  getNotesState,
  getText,
  resetNotesForTests,
  saveText,
  startNotes,
  trashNote,
  restoreNote,
} from "../src/notes/store";
import { resetSettingsStoreForTests } from "../src/settings/store";

beforeEach(async () => {
  resetSettingsStoreForTests();
  await startNotes(new MemoryBackend());
});
afterEach(() => resetNotesForTests());

async function setBody(id: string, body: string): Promise<void> {
  const { text, rev } = await getText(id);
  const fm = parseNote(text).source.frontmatter!;
  await saveText(id, fm.open + fm.yaml + fm.close + body, rev);
}
/** The store follows backend events asynchronously. */
const settle = () => new Promise((r) => setTimeout(r, 20));
const sources = (id: string) => backlinksOf(id).map((b) => b.source);

describe("backlinks from the notes store", () => {
  it("follows edits, trash and restore through the change events", async () => {
    const a = await createNote();
    const b = await createNote();
    await setBody(a, "# Alpha\n");
    await setBody(b, `# Beta\nsee [[${a}|alpha]] and [[Alpha]]\n`);
    await settle();
    expect(sources(a)).toEqual([b, b]);
    await setBody(b, "# Beta\nno links\n");
    await settle();
    expect(sources(a)).toEqual([]);
    await setBody(b, `# Beta\n[[${a}]]\n`);
    await settle();
    await trashNote(a);
    await settle();
    expect(sources(a)).toEqual([]);
    await restoreNote(a);
    await settle();
    expect(sources(a)).toEqual([b]);
  });

  it("is fed from the background text indexing of an existing vault", async () => {
    await resetNotesForTests();
    const backend = new MemoryBackend();
    const now = new Date().toISOString();
    const idA = ulid();
    const idB = ulid();
    await backend.create(createNoteText({ id: idA, created: now, updated: now }) + "# Alpha\n");
    await backend.create(
      createNoteText({ id: idB, created: now, updated: now }) + `# Beta\n[[${idA}]] [[alpha]]\n`,
    );
    await startNotes(backend);
    for (let i = 0; i < 100 && !getNotesState().indexed; i++) await settle();
    expect(getNotesState().indexed).toBe(true);
    expect(sources(idA)).toEqual([idB, idB]);
  });
});
