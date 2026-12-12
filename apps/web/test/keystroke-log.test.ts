import { describe, expect, it } from "vitest";
import { formatKeyEvent, pushLine, safeKey } from "../src/debug/keystroke-log";

describe("keystroke log", () => {
  it("never shows a typed character", () => {
    expect(safeKey("a")).toBe("char");
    expect(safeKey("한")).toBe("char");
    expect(safeKey(" ")).toBe("Space");
    expect(safeKey("Backspace")).toBe("Backspace");
  });
  it("formats keydown and beforeinput lines", () => {
    expect(
      formatKeyEvent({ type: "keydown", key: "Backspace", code: "Backspace", keyCode: 8 }),
    ).toBe("keydown Backspace code=Backspace composing=no keyCode=8");
    expect(
      formatKeyEvent({
        type: "keydown",
        key: "Process",
        code: "KeyA",
        isComposing: true,
        keyCode: 229,
      }),
    ).toContain("composing=yes keyCode=229");
    expect(
      formatKeyEvent({ type: "beforeinput", inputType: "deleteContentBackward", data: null }),
    ).toBe("beforeinput deleteContentBackward composing=no len=0");
    expect(formatKeyEvent({ type: "compositionend" })).toBe("compositionend");
  });
  it("keeps the last lines", () => {
    expect(pushLine(["a", "b"], "c", 2)).toEqual(["b", "c"]);
  });
});
