import { afterEach, describe, expect, it, vi } from "vitest";
import { cancelSingleClick, DOUBLE_CLICK_MS, singleClick } from "./click-gesture";
import { clearPicked, isPicked, pickByClick, pickedCount } from "./multi-select";

const plain = { ctrlKey: false, metaKey: false, shiftKey: false };
const order = ["A", "B", "C", "D"];

afterEach(() => {
  clearPicked();
  cancelSingleClick();
  vi.useRealTimers();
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

describe("single click vs double click", () => {
  it("waits for a second click; a keyboard click acts at once", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    singleClick({ detail: 1 }, "x", run);
    expect(run).not.toHaveBeenCalled();
    singleClick({ detail: 2 }, "x", run); // the second click of a double click
    vi.advanceTimersByTime(DOUBLE_CLICK_MS + 10);
    expect(run).not.toHaveBeenCalled();
    singleClick({ detail: 1 }, "x", run);
    vi.advanceTimersByTime(DOUBLE_CLICK_MS + 10);
    expect(run).toHaveBeenCalledTimes(1);
    singleClick({ detail: 0 }, "x", run);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
