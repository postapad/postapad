import { describe, expect, it } from "vitest";
import {
  createBacklinkIndex,
  createFlattenVault,
  findLinks,
  flattenNote,
  type FlattenNote,
} from "./index";

const A = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
const B = "01JFD3Q8ZK7W2N5V9XGMRT4B6D";

const note = (key: string, id: string, body: string): FlattenNote => ({
  key,
  id: id as FlattenNote["id"],
  trashed: false,
  code: false,
  body,
});

describe("note embeds", () => {
  it("a setext heading line is not a block note embed", () => {
    const s = findLinks(`![[${A}]]\n---\n\n![[${B}]]\n`);
    expect(s.noteEmbeds.map((e) => e.block)).toEqual([false, true]);
  });

  it("an embed indented four spaces is not a block note embed", () => {
    const s = findLinks(`para\n    ![[${A}]]\n`);
    expect(s.noteEmbeds.map((e) => e.block)).toEqual([false]);
  });

  it("counts as a backlink but not as a broken link", () => {
    const body = `x\n\n![[${B}|b]]\n![[01JFD3Q8ZK7W2N5V9XGMRT4B6Z]]\n`;
    const scan = findLinks(body);
    const ix = createBacklinkIndex([
      { key: "a", id: A as never, title: "A", trashed: false, links: [], embeds: scan.noteEmbeds },
      { key: "b", id: B as never, title: "B", trashed: false, links: [] },
    ]);
    expect(ix.backlinks("b").map((b) => [b.source, b.embed, b.link.from])).toEqual([
      ["a", true, 3],
    ]);
    expect(ix.broken()).toEqual([]);
    expect(ix.brokenFrom("a")).toEqual([]);
    const problems = ix.brokenFrom("a", true);
    expect(problems.map((p) => [p.state, p.link.from])).toEqual([["missing", 37]]);
  });

  it("reports why an embed was not expanded", () => {
    const vault = createFlattenVault([
      note("a", A, `![[${B}#Nope]]\n\n![[${A}]]\n`),
      note("b", B, "# Yes\n"),
    ]);
    const r = flattenNote("a", vault);
    expect(r.expanded).toBe(0);
    expect(r.skipped.map((s) => s.reason)).toEqual(["no-heading", "loop"]);
  });

  it("stops after 500 expansions", () => {
    const body = Array.from({ length: 502 }, () => `![[${B}]]\n`).join("");
    const r = flattenNote("a", createFlattenVault([note("a", A, body), note("b", B, "x\n")]));
    expect(r.expanded).toBe(500);
    expect(r.skipped.map((s) => s.reason)).toEqual(["too-many", "too-many"]);
  });
});
