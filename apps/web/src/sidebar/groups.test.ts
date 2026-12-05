import { describe, expect, it } from "vitest";
import { groupRows, trashedGroups } from "./groups";

describe("groupRows", () => {
  it("lists groups in tree order with nested note counts", () => {
    const rows = groupRows(
      ["b", "a/b", "a", "a b", "a/b/c"],
      [{ group: "a/b/c" }, { group: "a/b" }, { group: "a" }, { group: "b" }, { group: "" }],
    );
    expect(rows.map((r) => [r.path, r.name, r.depth, r.count])).toEqual([
      ["a", "a", 0, 3],
      ["a/b", "b", 1, 2],
      ["a/b/c", "c", 2, 1],
      ["a b", "a b", 0, 0],
      ["b", "b", 0, 1],
    ]);
  });

  it("ignores the vault root", () => {
    expect(groupRows([""], [])).toEqual([]);
  });
});

describe("trashedGroups", () => {
  it("offers the top-most folder of notes trashed together", () => {
    const rows = trashedGroups([
      { group: "a", trashedAt: 10 },
      { group: "a/b", trashedAt: 10 },
      { group: "a/b/c", trashedAt: 10 },
      { group: "a/b/c", trashedAt: 10 },
    ]);
    expect(rows).toEqual([{ path: "a", trashedAt: 10, count: 4 }]);
  });

  it("keeps batches apart and skips a single note and root notes", () => {
    const rows = trashedGroups([
      { group: "x", trashedAt: 5 },
      { group: "y", trashedAt: 7 },
      { group: "y", trashedAt: 7 },
      { group: "y", trashedAt: 3 },
      { group: "", trashedAt: 7 },
      { group: "", trashedAt: 7 },
      { group: "z", trashedAt: null },
    ]);
    expect(rows).toEqual([{ path: "y", trashedAt: 7, count: 2 }]);
  });

  it("lists sibling folders of one batch separately", () => {
    const rows = trashedGroups([
      { group: "a", trashedAt: 1 },
      { group: "a", trashedAt: 1 },
      { group: "b", trashedAt: 1 },
      { group: "b", trashedAt: 1 },
    ]);
    expect(rows.map((r) => r.path)).toEqual(["a", "b"]);
  });
});
