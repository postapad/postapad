import { describe, expect, it } from "vitest";
import { groupOverviews, notesInGroup, overviewOfGroup } from "./group-overview";

const n = (id: string, group: string, overview = false) => ({ id, group, overview });

describe("group overview", () => {
  it("uses the lowest id when two notes of a folder are marked, and lists the other", () => {
    const o = overviewOfGroup(
      [n("01B", "work", true), n("01A", "work", true), n("01C", "work")],
      "work",
    );
    expect(o).toEqual({ id: "01A", also: ["01B"] });
  });

  it("ignores a marked note in the root and unmarked notes", () => {
    expect(groupOverviews([n("01A", "", true), n("01B", "x")]).size).toBe(0);
    expect(overviewOfGroup([n("01A", "", true)], "")).toBeNull();
  });

  it("maps by folder, not by subtree, and follows a rename (the folder is the key)", () => {
    const all = [n("01A", "a", true), n("01B", "a/b", true)];
    expect(overviewOfGroup(all, "a")?.id).toBe("01A");
    expect(overviewOfGroup(all, "a/b")?.id).toBe("01B");
    expect(
      overviewOfGroup(
        all.map((x) => ({ ...x, group: x.group.replace("a", "c") })),
        "c",
      )?.id,
    ).toBe("01A");
  });

  it("lists the other notes of the group, optionally with subgroups", () => {
    const all = [n("01A", "w", true), n("01B", "w"), n("01C", "w/s"), n("01D", "ww")];
    expect(notesInGroup(all, "w", "01A", false).map((x) => x.id)).toEqual(["01B"]);
    expect(notesInGroup(all, "w", "01A", true).map((x) => x.id)).toEqual(["01B", "01C"]);
  });
});
