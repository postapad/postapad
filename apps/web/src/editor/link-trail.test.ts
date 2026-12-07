import { describe, expect, it } from "vitest";
import { trailAfterFollow } from "./link-trail";

describe("trailAfterFollow", () => {
  it("adds the note left behind", () => {
    expect(trailAfterFollow([], "a", "b")).toEqual(["a"]);
    expect(trailAfterFollow(["a"], "b", "c")).toEqual(["a", "b"]);
  });

  it("cuts the trail back when the link leads to a note already on it", () => {
    expect(trailAfterFollow(["a", "b"], "c", "a")).toEqual([]);
    expect(trailAfterFollow(["a", "b", "c"], "d", "b")).toEqual(["a"]);
  });
});
