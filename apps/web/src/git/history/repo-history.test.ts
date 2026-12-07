import { parseNote, displayTitle } from "@postapad/core";
import { describe, expect, it } from "vitest";
import { FakeGitHub } from "../../../../../packages/git-sync/test/support/fake-github";
import { makeDevice } from "../../../../../packages/git-sync/test/support/device";
import {
  earlierHistoryNotInRepo,
  findDeletedNotes,
  groupOfPath,
  listHistory,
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
    const gone = await findDeletedNotes(transport, "main");
    expect(gone.map((g) => g.path)).toEqual(["Work/b.md"]);
    expect(await transport.getBlob(gone[0]!.sha).then((b) => new TextDecoder().decode(b))).toBe(
      "b2\n",
    );
    expect(groupOfPath("Work/b.md")).toBe("Work");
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
