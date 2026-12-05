import { describe, expect, it } from "vitest";
import { groupJoin, groupLeaf, groupParent, isInGroup } from "./groups";

describe("group path helpers", () => {
  it("parent, leaf and join", () => {
    expect(groupParent("a/b/c")).toBe("a/b");
    expect(groupParent("a")).toBe("");
    expect(groupParent("")).toBe("");
    expect(groupLeaf("a/b/c")).toBe("c");
    expect(groupLeaf("a")).toBe("a");
    expect(groupLeaf("")).toBe("");
    expect(groupJoin("", "a")).toBe("a");
    expect(groupJoin("a/b", "c")).toBe("a/b/c");
  });

  it("isInGroup compares whole segments, ignoring case and normalization", () => {
    expect(isInGroup("a", "a")).toBe(true);
    expect(isInGroup("a/b", "a")).toBe(true);
    expect(isInGroup("ab", "a")).toBe(false);
    expect(isInGroup("a", "a/b")).toBe(false);
    expect(isInGroup("Work/Sub", "work")).toBe(true);
    expect(isInGroup("메모/x", "메모".normalize("NFD"))).toBe(true);
    expect(isInGroup("anything/here", "")).toBe(true);
    expect(isInGroup("", "a")).toBe(false);
  });
});
