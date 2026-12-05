import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryBackend } from "@postapad/core";
import {
  getBackend,
  planLabelRewrite,
  renameLabelInNotes,
  resetNotesForTests,
  setBeforeChange,
  setWriteCheck,
  startNotes,
} from "../src/notes/store";
import { resetSettingsStoreForTests } from "../src/settings/store";

const ID_A = "01J0000000000000000000000A";
const ID_B = "01J0000000000000000000000B";
const ID_C = "01J0000000000000000000000C";
const ID_D = "01J0000000000000000000000D";
const NOW = new Date("2027-01-02T03:04:05.000Z");

function note(id: string, body: string, eol = "\n"): string {
  return (
    [
      "---",
      `id: ${id}`,
      "created: 2026-12-05T13:20:00+09:00",
      "updated: 2026-12-05T13:20:00+09:00",
      "# keep this comment",
      "postapad: 1",
      "---",
      "",
    ].join(eol) + body
  );
}

beforeEach(async () => {
  resetSettingsStoreForTests();
  await startNotes(new MemoryBackend());
});
afterEach(() => resetNotesForTests());

describe("label rewrite across notes", () => {
  it("counts, then rewrites only label names, keeping resolved labels struck through", async () => {
    const b = getBackend();
    const a = note(ID_A, "[중요] 첫 줄\r\n~~[중요]~~ 둘째 `[중요]`\r\n", "\r\n");
    const c = note(ID_B, "```\n[중요]\n```\n[긴급]\n");
    await b.create(a);
    await b.create(c);
    await b.create(note(ID_C, "[중요] in the trash\n"));
    await b.trash(ID_C);
    await startNotes(b);
    expect(await planLabelRewrite("중요", "핵심")).toEqual({ notes: 1, occurrences: 2 });

    const r = await renameLabelInNotes("중요", "핵심", () => NOW, 540);
    expect(r).toEqual({ notes: 1, occurrences: 2, skipped: [], refused: [] });
    const got = (await b.read(ID_A)).text;
    expect(got).toBe(
      a
        .replace("[중요] 첫", "[핵심] 첫")
        .replace("~~[중요]~~", "~~[핵심]~~")
        .replace("updated: 2026-12-05T13:20:00+09:00", "updated: 2027-01-02T12:04:05+09:00"),
    );
    expect((await b.read(ID_B)).text).toBe(c);
    expect((await b.read(ID_C)).text).toContain("[중요] in the trash");
  });

  it("settles open notes first and skips a note that changed meanwhile", async () => {
    const b = getBackend();
    await b.create(note(ID_A, "[a] one\n"));
    await b.create(note(ID_B, "[a] two\n"));
    await startNotes(b);
    const settled: string[] = [];
    setBeforeChange(async (id) => {
      settled.push(id);
    });
    const orig = b.readMany.bind(b);
    b.readMany = async (ids) => {
      const recs = await orig(ids);
      const other = recs.find((x) => x?.id === ID_B)!;
      await b.write(ID_B, other.text + "typed meanwhile\n", { expectedRev: other.rev });
      return recs;
    };
    const r = await renameLabelInNotes("a", "b", () => NOW);
    setBeforeChange(null);
    expect(settled.sort()).toEqual([ID_A, ID_B]);
    expect(r.notes).toBe(1);
    expect(r.skipped).toEqual([ID_B]);
    expect((await b.read(ID_A)).text).toContain("[b] one");
    expect((await b.read(ID_B)).text).toContain("[a] two\ntyped meanwhile");
  });

  it("does nothing when this tab cannot write", async () => {
    await getBackend().create(note(ID_D, "[a]\n"));
    await startNotes(getBackend());
    setWriteCheck(() => false);
    try {
      await expect(renameLabelInNotes("a", "b")).rejects.toMatchObject({ code: "unavailable" });
    } finally {
      setWriteCheck(() => true);
    }
    expect((await getBackend().read(ID_D)).text).toContain("[a]");
  });

  it("lists the notes the rename refuses and leaves them as they were", async () => {
    const b = getBackend();
    const clash = note(ID_A, ["[a] one", "", "[b]: https://example.com", ""].join("\n"));
    const newer = note(ID_C, "[a] three\n").replace("postapad: 1", "postapad: 2");
    const fine = note(ID_D, "[a] four, no clash here\n");
    for (const t of [clash, newer, fine]) await b.create(t);
    await startNotes(b);
    // "b" clashes with a link reference definition only in the first note; the newer note is read-only.
    const r = await renameLabelInNotes("a", "b", () => NOW);
    expect(r.notes).toBe(1);
    expect(r.skipped).toEqual([]);
    expect([...r.refused].sort()).toEqual([ID_A, ID_C]);
    expect((await b.read(ID_A)).text).toBe(clash);
    expect((await b.read(ID_C)).text).toBe(newer);
    expect((await b.read(ID_D)).text).toContain("[b] four");

    const r2 = await renameLabelInNotes("a", "x]y", () => NOW);
    expect(r2.notes).toBe(0);
    expect(r2.refused.length).toBe(2);
  });
});
