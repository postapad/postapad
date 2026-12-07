import { parseNote, displayTitle } from "@postapad/core";
import { describe, expect, it } from "vitest";
import { FakeGitHub } from "../../../../../packages/git-sync/test/support/fake-github";
import { makeDevice } from "../../../../../packages/git-sync/test/support/device";
import {
  earlierHistoryNotInRepo,
  findDeletedNotes,
  groupOfPath,
  listHistory,
  listNoteHistory,
  notePathAtBase,
  recoveredNoteText,
  textAt,
} from "./repo-history";

const ID = "01JH0000000000000000000001";
const note = (body: string) =>
  `---\nid: ${ID}\ncreated: 2026-01-01T00:00:00+00:00\nupdated: 2026-01-01T00:00:00+00:00\ntitle: "Plan"\n---\n${body}`;

function setup() {
  const fake = new FakeGitHub({ owner: "o", name: "r" });
  const dev = makeDevice({ fake });
  return { fake, transport: dev.transport };
}

describe("repository history", () => {
  it("lists the commits that touched a file and reads its text at each", async () => {
    const { fake, transport } = setup();
    for (let i = 1; i <= 10; i++)
      fake.seed({ "Plan.md": note(`v${String(i)}\n`), "Other.md": `o${String(i % 2)}\n` });
    const page = await listHistory(transport, "main", "Plan.md");
    expect(page.commits).toHaveLength(10);
    expect(page.next).toBeNull();
    expect(await textAt(transport, page.commits[0]!, "Plan.md")).toContain("v10");
    expect(await textAt(transport, page.commits[9]!, "Plan.md")).toContain("v1\n");
    expect(await textAt(transport, page.commits[3]!, "missing.md")).toBeNull();
  });

  it("finds notes deleted from the branch", async () => {
    const { fake, transport } = setup();
    fake.seed({ "a.md": "a\n", "Work/b.md": "b1\n" });
    fake.seed({ "a.md": "a\n", "Work/b.md": "b2\n" });
    fake.seed({ "a.md": "a\n" });
    fake.seed({ "a.md": "a2\n" });
    const gone = (await findDeletedNotes(transport, "main")).notes;
    expect(gone.map((g) => g.path)).toEqual(["Work/b.md"]);
    expect(await transport.getBlob(gone[0]!.sha).then((b) => new TextDecoder().decode(b))).toBe(
      "b2\n",
    );
    expect(groupOfPath("Work/b.md")).toBe("Work");
  });

  it("pages through deleted notes from a cursor", async () => {
    const { fake, transport } = setup();
    fake.seed({ "a.md": "a\n", "b.md": "b\n", "c.md": "c\n" });
    fake.seed({ "a.md": "a\n", "b.md": "b\n" });
    fake.seed({ "a.md": "a\n" });
    fake.seed({ "a.md": "a2\n" });
    const first = await findDeletedNotes(transport, "main", null, 2);
    expect(first.notes.map((n) => n.path)).toEqual(["b.md"]);
    expect(first.next).not.toBeNull();
    const second = await findDeletedNotes(transport, "main", first.next, 2);
    expect(second.notes.map((n) => n.path)).toEqual(["c.md"]);
    expect(second.next).toBeNull();
  });

  it("follows a note across a move and a rename with an edit", async () => {
    const { fake, transport } = setup();
    const other = "01JH0000000000000000000002";
    const otherText = `---\nid: ${other}\ncreated: 2026-01-01T00:00:00+00:00\nupdated: 2026-01-01T00:00:00+00:00\ntitle: "Other"\n---\no\n`;
    fake.seed({ "Old.md": note("v1\n"), "Other.md": otherText });
    fake.seed({ "Old.md": note("v2\n"), "Other.md": otherText });
    fake.seed({ "Work/Old.md": note("v2\n"), "Other.md": otherText }); // moved unchanged
    fake.seed({ "Work/Plan.md": note("v3\n"), "Other.md": otherText }); // renamed and edited
    fake.seed({ "Work/Plan.md": note("v4\n"), "Other.md": otherText });
    fake.seed({ "Old.md": "someone else's file\n", "Work/Plan.md": note("v4\n") }); // old name reused

    const page1 = await listNoteHistory(transport, "main", "Work/Plan.md", ID);
    expect(page1.items.map((i) => i.path)).toEqual(["Work/Plan.md", "Work/Plan.md"]);
    expect(page1.next).not.toBeNull();
    const page2 = await listNoteHistory(transport, "main", "Work/Plan.md", ID, page1.next);
    expect(page2.items.map((i) => i.path)).toEqual(["Work/Old.md"]);
    const page3 = await listNoteHistory(transport, "main", "Work/Plan.md", ID, page2.next);
    expect(page3.items.map((i) => i.path)).toEqual(["Old.md", "Old.md"]);
    expect(await textAt(transport, page3.items[1]!.commit, "Old.md")).toContain("v1");
    expect(page3.next).toBeNull();
  });

  it("does not show another note that once lived at the same path", async () => {
    const { fake, transport } = setup();
    const a = "01JH0000000000000000000003";
    const aText = `---\nid: ${a}\ncreated: 2026-01-01T00:00:00+00:00\nupdated: 2026-01-01T00:00:00+00:00\ntitle: "A"\n---\na\n`;
    fake.seed({ "P.md": aText, "k.md": "k\n" });
    fake.seed({ "P.md": aText + "more\n", "k.md": "k\n" });
    fake.seed({ "k.md": "k\n" }); // A deleted
    fake.seed({ "P.md": note("b1\n"), "k.md": "k\n" }); // B created at the same path
    fake.seed({ "P.md": note("b2\n"), "k.md": "k\n" });
    const page = await listNoteHistory(transport, "main", "P.md", ID);
    expect(page.items).toHaveLength(2);
    expect(page.next).toBeNull();
  });

  it("finds a renamed note even when the commit deleted many other notes", async () => {
    const { fake, transport } = setup();
    const many: Record<string, string> = {};
    for (let i = 0; i < 8; i++) many[`a${String(i)}.md`] = `x${String(i)}\n`;
    fake.seed({ ...many, "zz/Old.md": note("v1\n") });
    fake.seed({ "zz/New.md": note("v2\n") }); // eight notes deleted, this one renamed and edited
    const page = await listNoteHistory(transport, "main", "zz/New.md", ID);
    expect(page.next).not.toBeNull();
    const older = await listNoteHistory(transport, "main", "zz/New.md", ID, page.next);
    expect(older.items.map((i) => i.path)).toEqual(["zz/Old.md"]);
  });

  it("stops at a note's creation when no other file carried its id", async () => {
    const { fake, transport } = setup();
    fake.seed({ "x.md": "x\n" });
    fake.seed({ "x.md": "x\n", "Plan.md": note("v1\n") });
    const page = await listNoteHistory(transport, "main", "Plan.md", ID);
    expect(page.items).toHaveLength(1);
    expect(page.next).toBeNull();
  });

  it("applies the one-day margin to the earlier-history line", () => {
    const day = 24 * 3600 * 1000;
    expect(earlierHistoryNotInRepo(10 * day, 7 * day)).toBe(true);
    expect(earlierHistoryNotInRepo(10 * day, 10 * day - 1000)).toBe(false);
    expect(earlierHistoryNotInRepo(10 * day, 9 * day)).toBe(false);
  });

  it("makes a recovered note with a new id and the marked title", () => {
    const text = recoveredNoteText(
      note("hello\n"),
      "01JH0000000000000000000009",
      "2026-12-06T10:00:00+09:00",
    );
    const p = parseNote(text);
    expect(p.id).toBe("01JH0000000000000000000009");
    expect(displayTitle(p)).toBe("Recovered: Plan");
    expect(text).toContain("hello\n");
  });

  it("finds a note's path in the base index", async () => {
    const dev = makeDevice({ fake: new FakeGitHub({ owner: "o", name: "r" }) });
    await dev.store.saveBaseIndex("VAULT", {
      commit: "c1",
      entries: [
        { path: "G/Plan.md", sha: "s", mode: "100644", size: 1, noteId: ID, title: "Plan" },
      ],
    });
    const st = { ...dev.store.current!, base: { commit: "c1", tree: "t", syncedAt: 0 } };
    expect(await notePathAtBase(dev.store, "VAULT", st, ID.toLowerCase())).toBe("G/Plan.md");
    expect(await notePathAtBase(dev.store, "VAULT", { ...st, base: null }, ID)).toBeNull();
  });
});
