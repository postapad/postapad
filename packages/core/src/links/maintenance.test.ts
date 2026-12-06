import { describe, expect, it } from "vitest";
import { createBacklinkIndex } from "./backlinks";
import { findLinks } from "./find";
import { duplicateTitles, orphanKeys, wantedTargets } from "./maintenance";
import type { Ulid } from "../format/types";
import type { LinkSource } from "./types";

const A = "01JFD3Q8ZK7W2N5V9XGMRT4B6C" as Ulid;
const B = "01JFD3Q8ZK7W2N5V9XGMRT4B6D" as Ulid;
const C = "01JFD3Q8ZK7W2N5V9XGMRT4B6E" as Ulid;

function src(key: string, id: Ulid, title: string, body: string, trashed = false): LinkSource {
  return { key, id, title, trashed, links: findLinks(body).notes };
}

describe("wantedTargets", () => {
  it("groups missing title links by key, counts notes, picks the most used spelling", () => {
    const ix = createBacklinkIndex([
      src("a", A, "Alpha", "[[Plan]] [[plan]] [[Plan]] [[Zeta]]"),
      src("b", B, "Beta", "[[PLAN]] [[Alpha]] [[01JFD3Q8ZK7W2N5V9XGMRT4B6Z]]"),
      src("c", C, "Gamma", "[[Zeta]] [[Plan]]", true),
    ]);
    const w = wantedTargets(ix);
    expect(w.map((x) => [x.key, x.target, x.notes, x.sources.length])).toEqual([
      ["plan", "Plan", 2, 4],
      ["zeta", "Zeta", 1, 1],
    ]);
  });
  it("ties go to the spelling that sorts first; ambiguous and trashed targets are not wanted", () => {
    const ix = createBacklinkIndex([
      src("a", A, "Dup", "[[x]] [[X]] [[Dup]] [[Gone]]"),
      src("b", B, "Dup", ""),
      src("c", C, "Gone", "", true),
    ]);
    expect(wantedTargets(ix).map((x) => x.target)).toEqual(["X"]);
  });
  it("is empty once the note exists", () => {
    const ix = createBacklinkIndex([src("a", A, "Alpha", "[[Beta]]")]);
    expect(wantedTargets(ix)).toHaveLength(1);
    ix.update(src("b", B, "beta", ""));
    expect(wantedTargets(ix)).toHaveLength(0);
  });
});

describe("orphanKeys", () => {
  it("lists notes nothing links to; id links, title links and embeds count", () => {
    const ix = createBacklinkIndex([
      src("a", A, "Alpha", `[[Beta]] [[${C}]]`),
      src("b", B, "Beta", ""),
      src("c", C, "Gamma", ""),
      src("d", "01JFD3Q8ZK7W2N5V9XGMRT4B6F" as Ulid, "Delta", ""),
    ]);
    expect(orphanKeys(ix, ["a", "b", "c", "d"])).toEqual(["a", "d"]);
  });
  it("a note embed to an id held by several notes counts as reaching all of them", () => {
    const scan = findLinks(`![[${A}]]`);
    const ix = createBacklinkIndex([
      src("a", A, "Alpha", ""),
      src("b", A, "Beta", ""),
      { key: "c", id: C, title: "Gamma", trashed: false, links: [], embeds: scan.noteEmbeds },
    ]);
    expect(orphanKeys(ix, ["a", "b"])).toEqual([]);
    expect(ix.broken()).toEqual([]);
  });
  it("a link from the trash does not count; a note linked only by itself is an orphan", () => {
    const ix = createBacklinkIndex([
      src("a", A, "Alpha", "[[Alpha]]"),
      src("b", B, "Beta", "[[Alpha]]", true),
    ]);
    expect(orphanKeys(ix, ["a"])).toEqual(["a"]);
  });
  it("notes sharing a linked title are not orphans", () => {
    const ix = createBacklinkIndex([
      src("a", A, "Same", ""),
      src("b", B, "Same", ""),
      src("c", C, "Other", "[[Same]]"),
    ]);
    expect(orphanKeys(ix, ["a", "b", "c"])).toEqual(["c"]);
  });
});

describe("duplicateTitles", () => {
  it("groups notes outside the trash by title key, ignoring untitled notes", () => {
    const d = duplicateTitles([
      { key: "k2", title: "Plan", trashed: false },
      { key: "k1", title: " plan ", trashed: false },
      { key: "k3", title: "Plan", trashed: true },
      { key: "k4", title: "", trashed: false },
      { key: "k5", title: "", trashed: false },
      { key: "k6", title: "Solo", trashed: false },
    ]);
    expect(d).toEqual([{ key: "plan", keys: ["k1", "k2"] }]);
  });
});
