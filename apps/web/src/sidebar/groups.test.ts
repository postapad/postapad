import { describe, expect, it } from "vitest";
import {
  NO_PREFS,
  flatRows,
  canMoveGroup,
  groupChoices,
  groupRows,
  movedPath,
  parseExpanded,
  pruneExpanded,
  renameExpanded,
  serializeExpanded,
  sortGroupNotes,
  trashedGroups,
  treeKey,
  treeRows,
  typeaheadIndex,
  type TreeNote,
} from "./groups";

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

const sample = () =>
  groupRows(["a", "a/b", "a/b/c", "a/d", "e"], [{ group: "a/b/c" }, { group: "e" }]);

describe("treeRows", () => {
  it("shows only the top level when nothing is expanded", () => {
    const rows = treeRows(sample(), new Set());
    expect(rows.map((r) => [r.path, r.hasChildren, r.expanded])).toEqual([
      ["a", true, false],
      ["e", false, false],
    ]);
  });

  it("shows children of expanded groups only, with sibling positions", () => {
    const rows = treeRows(sample(), new Set(["a", "a/b/c"]));
    expect(rows.map((r) => r.path)).toEqual(["a", "a/b", "a/d", "e"]);
    const d = rows.find((r) => r.path === "a/d")!;
    expect([d.posinset, d.setsize]).toEqual([2, 2]);
    expect(rows[0]!.expanded).toBe(true);
  });

  it("lists the notes of an open group after its subgroups", () => {
    const notes = new Map([
      ["a", [{ id: "n1", title: "One" }]],
      ["e", [{ id: "n2", title: "Two" }]],
    ]);
    const closed = treeRows(sample(), new Set(), notes);
    expect(closed.map((r) => [r.path, r.hasChildren])).toEqual([
      ["a", true],
      ["e", true],
    ]);
    const rows = treeRows(sample(), new Set(["a", "e"]), notes);
    expect(rows.map((r) => r.kind)).toEqual(["group", "group", "group", "note", "group", "note"]);
    const n = rows.find((r) => r.id === "n1")!;
    expect([n.parent, n.depth, n.posinset, n.setsize]).toEqual(["a", 1, 3, 3]);
    expect(treeKey("ArrowLeft", rows, rows.indexOf(n))).toEqual({
      type: "focus",
      index: 0,
    });
  });

  it("ignores expanded state of a group without children", () => {
    expect(treeRows(sample(), new Set(["e"])).find((r) => r.path === "e")!.expanded).toBe(false);
  });
});

describe("treeKey", () => {
  const rows = treeRows(sample(), new Set(["a"]));
  it("moves with arrows, Home and End", () => {
    expect(treeKey("ArrowDown", rows, 0)).toEqual({ type: "focus", index: 1 });
    expect(treeKey("ArrowUp", rows, 0)).toEqual({ type: "focus", index: 0 });
    expect(treeKey("Home", rows, 2)).toEqual({ type: "focus", index: 0 });
    expect(treeKey("End", rows, 0)).toEqual({ type: "focus", index: rows.length - 1 });
  });
  it("expands, enters, collapses and goes to the parent", () => {
    expect(treeKey("ArrowRight", rows, 1)).toEqual({ type: "expand" }); // a/b is collapsed
    expect(treeKey("ArrowRight", rows, 0)).toEqual({ type: "focus", index: 1 }); // a is open
    expect(treeKey("ArrowLeft", rows, 0)).toEqual({ type: "collapse" });
    expect(treeKey("ArrowLeft", rows, 1)).toEqual({ type: "focus", index: 0 });
    expect(treeKey("ArrowLeft", rows, rows.length - 1)).toBeNull(); // top-level leaf
    expect(treeKey("ArrowRight", rows, rows.length - 1)).toBeNull();
  });
  it("mirrors left and right for right-to-left text", () => {
    expect(treeKey("ArrowLeft", rows, 1, true)).toEqual({ type: "expand" });
  });
  it("toggles with Enter and Space on a group that has children", () => {
    expect(treeKey("Enter", rows, 0)).toEqual({ type: "toggle" });
    expect(treeKey(" ", rows, rows.length - 1)).toBeNull();
    expect(treeKey("q", rows, 0)).toBeNull();
  });
});

describe("typeaheadIndex", () => {
  const rows = [{ name: "Alpha" }, { name: "beta" }, { name: "Bravo" }, { name: "알파" }];
  it("finds the next name with the prefix, ignoring case, wrapping around", () => {
    expect(typeaheadIndex(rows, 0, "b")).toBe(1);
    expect(typeaheadIndex(rows, 1, "br")).toBe(2);
    expect(typeaheadIndex(rows, 3, "al")).toBe(0);
    expect(typeaheadIndex(rows, 0, "알")).toBe(3);
    expect(typeaheadIndex(rows, 0, "z")).toBe(-1);
  });
  it("cycles with a repeated letter", () => {
    expect(typeaheadIndex(rows, 1, "bb")).toBe(2);
    expect(typeaheadIndex(rows, 2, "bb")).toBe(1);
  });
});

describe("moving", () => {
  it("offers the top level and every group but the moving one and its subgroups", () => {
    expect(groupChoices(["a", "a/b", "c"]).map((c) => c.path)).toEqual(["", "a", "a/b", "c"]);
    expect(groupChoices(["a", "a/b", "c"], "a").map((c) => c.path)).toEqual(["", "c"]);
  });
  it("computes the new path and refuses no-op or cyclic moves", () => {
    expect(movedPath("a/b", "")).toBe("b");
    expect(movedPath("b", "x/y")).toBe("x/y/b");
    expect(canMoveGroup("a/b", "a")).toBe(false);
    expect(canMoveGroup("a", "a/b")).toBe(false);
    expect(canMoveGroup("a", "a")).toBe(false);
    expect(canMoveGroup("a/b", "")).toBe(true);
  });
});

describe("remembered expanded groups", () => {
  it("round trips and tolerates garbage", () => {
    expect(parseExpanded(serializeExpanded(new Set(["b", "a/x"])))).toEqual(new Set(["a/x", "b"]));
    expect(parseExpanded(null)).toEqual(new Set());
    expect(parseExpanded("{")).toEqual(new Set());
    expect(parseExpanded('["a", 3, null]')).toEqual(new Set(["a"]));
  });
  it("drops groups that are gone and follows a rename", () => {
    expect(pruneExpanded(new Set(["a", "z"]), ["a"])).toEqual(new Set(["a"]));
    expect(renameExpanded(new Set(["a", "a/b", "ab"]), "a", "x/a")).toEqual(
      new Set(["x/a", "x/a/b", "ab"]),
    );
  });
});

describe("note order, pins and low-attention notes", () => {
  const A = "01AAAAAAAAAAAAAAAAAAAAAAAA";
  const B = "01BBBBBBBBBBBBBBBBBBBBBBBB";
  const C = "01CCCCCCCCCCCCCCCCCCCCCCCC";
  const notes: TreeNote[] = [
    { id: A, title: "Apple", created: 30, modified: 10 },
    { id: B, title: "Banana", created: 10, modified: 30 },
    { id: C, title: "Cherry", created: 20, modified: 20 },
  ];
  const ids = (l: readonly TreeNote[]) => l.map((n) => n.title[0]);

  it("sorts by name, modified and created in both directions", () => {
    expect(ids(sortGroupNotes(notes, "title-asc"))).toEqual(["A", "B", "C"]);
    expect(ids(sortGroupNotes(notes, "title-desc"))).toEqual(["C", "B", "A"]);
    expect(ids(sortGroupNotes(notes, "modified-desc"))).toEqual(["B", "C", "A"]);
    expect(ids(sortGroupNotes(notes, "modified-asc"))).toEqual(["A", "C", "B"]);
    expect(ids(sortGroupNotes(notes, "created-desc"))).toEqual(["A", "C", "B"]);
    expect(ids(sortGroupNotes(notes, "created-asc"))).toEqual(["B", "C", "A"]);
  });

  it("follows the manual order, with unlisted notes after it", () => {
    expect(ids(sortGroupNotes(notes, "manual", [C, A]))).toEqual(["C", "A", "B"]);
  });

  it("lists pinned groups first, a higher priority higher", () => {
    const rows = groupRows(["a", "b", "c"], []);
    const out = treeRows(rows, new Set(), new Map(), {
      ...NO_PREFS,
      pins: { b: 100, c: 900 },
    });
    expect(out.map((r) => [r.path, r.pin])).toEqual([
      ["c", 900],
      ["b", 100],
      ["a", undefined],
    ]);
  });

  it("folds low-attention notes behind a more row until it is opened", () => {
    const rows = groupRows(["g"], [{ group: "g" }]);
    const map = new Map([["g", notes]]);
    const prefs = { ...NO_PREFS, low: new Set([B]) };
    const closed = treeRows(rows, new Set(["g"]), map, prefs);
    expect(closed.map((r) => r.kind)).toEqual(["group", "note", "note", "more"]);
    expect(closed[3]!.folded).toBe(1);
    const open = treeRows(rows, new Set(["g"]), map, prefs, new Set(["g"]));
    expect(open.map((r) => [r.kind, r.low ?? false])).toEqual([
      ["group", false],
      ["note", false],
      ["note", false],
      ["more", false],
      ["note", true],
    ]);
    expect(open[4]!.id).toBe(B);
  });
});

describe("flatRows", () => {
  it("lists every note once, with its group name, in the sort order", () => {
    const notes = new Map([
      ["A", [{ id: "01", title: "Beta" }]],
      ["A/B", [{ id: "02", title: "Alpha" }]],
      ["", [{ id: "03", title: "Gamma" }]],
    ]);
    const rows = flatRows(notes, { ...NO_PREFS, low: new Set(["03"]) });
    expect(rows.map((r) => [r.name, r.groupName, r.parent, r.depth, !!r.low])).toEqual([
      ["Alpha", "A/B", "A/B", 0, false],
      ["Beta", "A", "A", 0, false],
      ["Gamma", "", "", 0, true],
    ]);
    expect(rows.map((r) => r.posinset)).toEqual([1, 2, 3]);
  });
});
