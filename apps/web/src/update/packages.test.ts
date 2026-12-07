import { describe, expect, it } from "vitest";
import { diffPackages, parsePackageList, summarizePackages } from "./packages";

describe("parsePackageList", () => {
  it("accepts name@version entries, scoped names included", () => {
    expect(parsePackageList(["@a/b@1.0.0", "c@2.1.0-beta.1"])).toEqual([
      "@a/b@1.0.0",
      "c@2.1.0-beta.1",
    ]);
    expect(parsePackageList([])).toEqual([]);
  });
  it("rejects the whole list when one entry is bad", () => {
    expect(parsePackageList(["a@1.0.0", "no-version"])).toBeNull();
    expect(parsePackageList(["a@1.0.0", 5])).toBeNull();
    expect(parsePackageList("a@1.0.0")).toBeNull();
    expect(parsePackageList(undefined)).toBeNull();
  });
});

describe("diffPackages", () => {
  it("reports added, removed and changed packages sorted by name", () => {
    const d = diffPackages(
      ["b@1.0.0", "c@1.0.0", "keep@1.0.0"],
      ["a@1.0.0", "b@1.1.0", "keep@1.0.0"],
    );
    expect(d).toEqual([
      { name: "a", from: [], to: ["1.0.0"] },
      { name: "b", from: ["1.0.0"], to: ["1.1.0"] },
      { name: "c", from: ["1.0.0"], to: [] },
    ]);
    expect(summarizePackages(d!)).toEqual({ added: 1, updated: 1, removed: 1 });
  });
  it("is empty when nothing changed", () => {
    expect(diffPackages(["a@1.0.0"], ["a@1.0.0"])).toEqual([]);
  });
  it("handles several versions of one package", () => {
    expect(diffPackages(["c@1.0.0", "c@2.0.0"], ["c@2.0.0", "c@3.0.0"])).toEqual([
      { name: "c", from: ["1.0.0", "2.0.0"], to: ["2.0.0", "3.0.0"] },
    ]);
    expect(diffPackages(["c@1.0.0"], ["c@1.0.0", "c@2.0.0"])).toEqual([
      { name: "c", from: ["1.0.0"], to: ["1.0.0", "2.0.0"] },
    ]);
  });
  it("is null when either list is unknown", () => {
    expect(diffPackages(null, ["a@1.0.0"])).toBeNull();
    expect(diffPackages(["a@1.0.0"], undefined)).toBeNull();
  });
});
