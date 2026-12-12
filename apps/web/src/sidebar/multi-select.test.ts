import { afterEach, describe, expect, it } from "vitest";
import { clearPicked, isPicked, pickByClick, pickedCount } from "./multi-select";

const plain = { ctrlKey: false, metaKey: false, shiftKey: false };
const order = ["A", "B", "C", "D"];

afterEach(() => {
  clearPicked();
});

describe("picking notes", () => {
  it("Ctrl/Cmd+click toggles, Shift+click picks a range, a plain click drops the pick", () => {
    expect(pickByClick({ ...plain, ctrlKey: true }, "B", order, null)).toBe(true);
    expect(pickByClick({ ...plain, metaKey: true }, "D", order, null)).toBe(true);
    expect([...order].filter(isPicked)).toEqual(["B", "D"]);
    expect(pickByClick({ ...plain, shiftKey: true }, "B", order, null)).toBe(true);
    expect([...order].filter(isPicked)).toEqual(["B", "C", "D"]);
    expect(pickByClick(plain, "A", order, null)).toBe(false);
    expect(pickedCount()).toBe(0);
  });
  it("the first Ctrl+click also takes the open note", () => {
    pickByClick({ ...plain, ctrlKey: true }, "C", order, "A");
    expect([...order].filter(isPicked)).toEqual(["A", "C"]);
  });
});
