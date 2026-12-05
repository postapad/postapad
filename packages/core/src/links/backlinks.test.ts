import { describe, expect, it } from "vitest";
import { createBacklinkIndex } from "./backlinks";
import { findLinks } from "./find";
import type { Ulid } from "../format/types";
import type { LinkSource } from "./types";

const A = "01JFD3Q8ZK7W2N5V9XGMRT4B6C" as Ulid;
const B = "01JFD3Q8ZK7W2N5V9XGMRT4B6D" as Ulid;

function src(
  key: string,
  id: Ulid | null,
  title: string,
  body: string,
  trashed = false,
): LinkSource {
  return { key, id, title, trashed, links: findLinks(body).notes };
}
const from = (ix: ReturnType<typeof createBacklinkIndex>, key: string) =>
  ix.backlinks(key).map((b) => [b.source, b.link.from]);

describe("backlink index updates", () => {
  it("replacing a note moves its links; removing drops them", () => {
    const ix = createBacklinkIndex([src("a", A, "Alpha", "x"), src("b", B, "Beta", `[[${A}]]`)]);
    expect(from(ix, "a")).toEqual([["b", 0]]);
    ix.update(src("b", B, "Beta", `text [[${B}]] [[Alpha]]`)); // now a self link and a title link
    expect(from(ix, "a")).toEqual([["b", 36]]);
    ix.remove("b");
    expect(from(ix, "a")).toEqual([]);
    expect(ix.size).toBe(1);
    ix.remove("zzz");
  });

  it("a rename turns a title link broken and an id link stays", () => {
    const b = src("b", B, "Beta", `[[Alpha]] [[${A}]]`);
    const ix = createBacklinkIndex([src("a", A, "Alpha", "x"), b]);
    expect(from(ix, "a")).toHaveLength(2);
    ix.update(src("a", A, "Renamed", "x"));
    expect(from(ix, "a")).toEqual([["b", 10]]);
    expect(ix.broken().map((x) => [x.state, x.link.from])).toEqual([["missing", 0]]);
  });

  it("trashing a note and restoring it flips the state of links to it", () => {
    const ix = createBacklinkIndex([src("a", A, "Alpha", "x"), src("b", B, "Beta", `[[${A}]]`)]);
    ix.update(src("a", A, "Alpha", "x", true));
    expect(from(ix, "a")).toEqual([]);
    expect(ix.resolve({ kind: "id", id: A })).toEqual({ state: "trashed", keys: ["a"] });
    expect(ix.broken()[0]?.state).toBe("trashed");
    ix.update(src("a", A, "Alpha", "x"));
    expect(from(ix, "a")).toEqual([["b", 0]]);
  });

  it("a link to a note added later resolves without touching the linking note", () => {
    const ix = createBacklinkIndex([src("b", B, "Beta", "[[Later]]")]);
    expect(ix.broken()).toHaveLength(1);
    ix.update(src("l", A, "later", "x"));
    expect(ix.broken()).toHaveLength(0);
    expect(from(ix, "l")).toEqual([["b", 0]]);
  });

  it("brokenFrom lists one note's links that are missing, trashed or ambiguous", () => {
    const C = "01JFD3Q8ZK7W2N5V9XGMRT4B6E" as Ulid;
    const D = "01JFD3Q8ZK7W2N5V9XGMRT4B6F" as Ulid;
    const Z = "01JFD3Q8ZK7W2N5V9XGMRT4B71";
    const body = `[[${A}]] [[nope]] [[${B}]] [[Twin]] [[${Z}]]`;
    const ix = createBacklinkIndex([
      src("a", A, "Alpha", "x"),
      src("t", B, "Gone", "x", true),
      src("c", C, "Twin", "x"),
      src("d", D, "twin", "x"),
      src("m", "01JFD3Q8ZK7W2N5V9XGMRT4B70" as Ulid, "Me", body),
    ]);
    const at = (s: string) => body.indexOf(s);
    expect(ix.brokenFrom("m").map((p) => [p.link.from, p.state, p.keys])).toEqual([
      [at("[[nope"), "missing", []],
      [at(`[[${B}`), "trashed", ["t"]],
      [at("[[Twin"), "ambiguous", ["c", "d"]],
      [at(`[[${Z}`), "missing", []],
    ]);
    expect(ix.brokenFrom("a")).toEqual([]);
    expect(ix.brokenFrom("t")).toEqual([]);
    expect(ix.brokenFrom("unknown")).toEqual([]);
  });
});
