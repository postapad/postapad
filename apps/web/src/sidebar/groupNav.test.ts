import { describe, expect, it } from "vitest";
import { filterCrumbs, groupUp, isGroupUpKey } from "./groupNav";

const key = (over: Partial<Parameters<typeof isGroupUpKey>[0]>) => ({
  key: "",
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  ...over,
});

describe("groupUp", () => {
  it("goes one level up and from the top level to all notes", () => {
    expect(groupUp("a/b/c")).toBe("a/b");
    expect(groupUp("a/b")).toBe("a");
    expect(groupUp("a")).toBeNull();
    expect(groupUp("")).toBeNull();
  });
});

describe("filterCrumbs", () => {
  it("starts at the root and names every level", () => {
    expect(filterCrumbs("a/b")).toEqual([
      { name: null, path: null },
      { name: "a", path: "a" },
      { name: "b", path: "a/b" },
    ]);
  });
  it("shows No group under the root", () => {
    expect(filterCrumbs("")).toEqual([
      { name: null, path: null },
      { name: "", path: "" },
    ]);
  });
});

describe("isGroupUpKey", () => {
  it("accepts Backspace and Alt+Left only", () => {
    expect(isGroupUpKey(key({ key: "Backspace" }))).toBe(true);
    expect(isGroupUpKey(key({ key: "ArrowLeft", altKey: true }))).toBe(true);
    expect(isGroupUpKey(key({ key: "ArrowLeft" }))).toBe(false);
    expect(isGroupUpKey(key({ key: "Backspace", ctrlKey: true }))).toBe(false);
    expect(isGroupUpKey(key({ key: "Backspace", isComposing: true }))).toBe(false);
  });
});
