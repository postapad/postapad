import { afterEach, describe, expect, it } from "vitest";
import {
  clearPicked,
  isPicked,
  pickByClick,
  pickExtendByKey,
  pickToggleByKey,
  pickedCount,
} from "./multi-select";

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

describe("picking notes with the keyboard", () => {
  it("Shift+Down extends from the focused row and Shift+Up shrinks it back", () => {
    pickExtendByKey(order, "B", "C");
    expect([...order].filter(isPicked)).toEqual(["B", "C"]);
    pickExtendByKey(order, "C", "D");
    expect([...order].filter(isPicked)).toEqual(["B", "C", "D"]);
    pickExtendByKey(order, "D", "C");
    expect([...order].filter(isPicked)).toEqual(["B", "C"]);
  });
  it("Ctrl/Cmd+Space toggles a row and the first one also takes the open note", () => {
    pickToggleByKey("C", "A");
    expect([...order].filter(isPicked)).toEqual(["A", "C"]);
    pickToggleByKey("C", "A");
    expect([...order].filter(isPicked)).toEqual(["A"]);
  });
});
