import { describe, expect, it } from "vitest";
import { createLabelsFile } from "@postapad/core";
import { copyLabels, parseUnmergedList, previewMerge } from "../src/labels/unmerged";

describe("unmerged label copies", () => {
  it("parses a list, a single legacy object, and refuses anything else", () => {
    const one = { text: "x", base: null, at: 1 };
    expect(parseUnmergedList(null)).toEqual([]);
    expect(parseUnmergedList(JSON.stringify(one))).toEqual([one]);
    expect(parseUnmergedList(JSON.stringify([one, one]))).toHaveLength(2);
    expect(parseUnmergedList("{no")).toBeNull();
    expect(parseUnmergedList(JSON.stringify([one, { text: 3 }]))).toBeNull();
  });

  it("reads the labels of a copy; text that is not a label file gives null", () => {
    const text = createLabelsFile([{ name: "a", color: "red", slot: null }]);
    expect(copyLabels(text)).toEqual([{ name: "a", color: "red" }]);
    expect(copyLabels("nope")).toBeNull();
  });

  it("previews a union: current order kept, new names appended, colours from the copy", () => {
    const p = previewMerge(
      [
        { name: "a", color: "red" },
        { name: "b", color: "blue" },
      ],
      [
        { name: "b", color: "green" },
        { name: "c", color: "gray" },
        { name: "a", color: "red" },
      ],
    );
    expect(p.added).toEqual([{ name: "c", color: "gray" }]);
    expect(p.recolored).toEqual([{ name: "b", from: "blue", to: "green" }]);
    expect(p.merged.map((d) => `${d.name}:${d.color}`)).toEqual(["a:red", "b:green", "c:gray"]);
  });
});
