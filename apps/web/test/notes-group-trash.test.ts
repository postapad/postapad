import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryBackend } from "@postapad/core";
import {
  getBackend,
  getEntry,
  getNotesState,
  openNote,
  patchMetadata,
  resetNotesForTests,
  setBeforeChange,
  setWriteCheck,
  startNotes,
  trashGroup,
} from "../src/notes/store";
import { resetSettingsStoreForTests } from "../src/settings/store";

const ID_A = "01J0000000000000000000000A";
const ID_B = "01J0000000000000000000000B";
const ID_C = "01J0000000000000000000000C";

function note(id: string, eol = "\n", extra = ""): string {
  return [
    "---",
    `id: ${id}`,
    "created: 2026-12-05T13:20:00+09:00",
    "updated: 2026-12-05T13:20:00+09:00",
    "# keep this comment",
    "mood:   'calm'",
    extra,
    "postapad: 1",
    "---",
    "Body 한글\u00a0text  ",
    "",
  ]
    .filter((l, i) => !(l === "" && i === 6))
    .join(eol);
}

beforeEach(async () => {
  resetSettingsStoreForTests();
  await startNotes(new MemoryBackend());
});
afterEach(() => resetNotesForTests());

describe("trashGroup in the notes store", () => {
  it("settles every note of the group first, then trashes them with one trashedAt", async () => {
    const b = getBackend();
    await b.create(note(ID_A), { group: "g" });
    await b.create(note(ID_B), { group: "g/sub" });
    await b.create(note(ID_C), { group: "other" });
    await startNotes(b); // reload the index
    const settled: string[] = [];
    setBeforeChange(async (id) => {
      settled.push(id);
    });
    await openNote(ID_A);
    const r = await trashGroup("g");
    setBeforeChange(null);
    expect(settled.sort()).toEqual([ID_A, ID_B]);
    expect(r.notes).toHaveLength(2);
    expect(new Set(r.notes.map((n) => n.trashedAt)).size).toBe(1);
    expect(getEntry(ID_A)!.trashedAt).not.toBeNull();
    expect(getEntry(ID_B)!.trashedAt).toBe(r.trashedAt);
    expect(getEntry(ID_C)!.trashedAt).toBeNull();
    expect(getNotesState().selectedId).toBeNull();
    expect(await b.listGroups()).toEqual(["other"]);
  });

  it("does nothing when write access is lost while notes are settled", async () => {
    const b = getBackend();
    await b.create(note(ID_A), { group: "g" });
    setBeforeChange(async () => setWriteCheck(() => false));
    try {
      await expect(trashGroup("g")).rejects.toMatchObject({ code: "unavailable" });
    } finally {
      setBeforeChange(null);
      setWriteCheck(() => true);
    }
    expect((await b.read(ID_A)).trashedAt).toBeNull();
    expect(await b.listGroups()).toEqual(["g"]);
  });
});

describe("patchMetadata", () => {
  const T = new Date("2027-01-02T03:04:05.000Z");
  const now = () => T;

  async function changedLines(eol: string): Promise<{ before: string[]; after: string[] }> {
    const b = getBackend();
    const text = note(ID_A, eol);
    await b.create(text);
    await startNotes(b);
    await patchMetadata(ID_A, { pinned: true }, now, 540);
    const after = (await b.read(ID_A)).text;
    return { before: text.split(eol), after: after.split(eol) };
  }

  for (const eol of ["\n", "\r\n"]) {
    it(`changes only the updated line and the changed key (${JSON.stringify(eol)})`, async () => {
      const { before, after } = await changedLines(eol);
      const gone = before.filter((l) => !after.includes(l));
      const added = after.filter((l) => !before.includes(l));
      expect(gone).toEqual(["updated: 2026-12-05T13:20:00+09:00"]);
      expect(added.sort()).toEqual(["pinned: true", "updated: 2027-01-02T12:04:05+09:00"]);
      expect(after.length).toBe(before.length + 1);
      for (const kept of ["# keep this comment", "mood:   'calm'", "Body 한글\u00a0text  "]) {
        expect(after).toContain(kept);
      }
    });
  }

  it("writes nothing when the patch changes nothing", async () => {
    const b = getBackend();
    await b.create(note(ID_A));
    await startNotes(b);
    const rev = (await b.read(ID_A)).rev;
    await patchMetadata(ID_A, { archived: null }, now);
    expect((await b.read(ID_A)).rev).toBe(rev);
  });
});

describe("patchMetadata timestamp", () => {
  for (const [offset, stamp] of [
    [540, "2027-01-02T12:04:05+09:00"],
    [-330, "2027-01-01T21:34:05-05:30"],
    [0, "2027-01-02T03:04:05+00:00"],
  ] as const) {
    it(`writes updated byte-exact at offset ${offset}`, async () => {
      const b = getBackend();
      const text = note(ID_A);
      await b.create(text);
      await startNotes(b);
      await patchMetadata(
        ID_A,
        { pinned: true },
        () => new Date("2027-01-02T03:04:05.987Z"),
        offset,
      );
      const expected = text.replace(
        "updated: 2026-12-05T13:20:00+09:00\n",
        `updated: ${stamp}\npinned: true\n`,
      );
      expect((await b.read(ID_A)).text).toBe(expected);
    });
  }
});
