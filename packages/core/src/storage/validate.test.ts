import { describe, expect, it } from "vitest";
import { checkGroupPath, groupKey, nameProblem, utf8Length } from "./validate";
import { isStorageError } from "./errors";

describe("storage validation", () => {
  it("counts UTF-8 bytes", () => {
    expect(utf8Length("")).toBe(0);
    expect(utf8Length("a")).toBe(1);
    expect(utf8Length("é")).toBe(2);
    expect(utf8Length("한")).toBe(3);
    expect(utf8Length("𝄞")).toBe(4);
    expect(utf8Length("\r\n")).toBe(2);
  });

  it("folds case and Unicode normalization in group keys", () => {
    expect(groupKey("Work/메모".normalize("NFD"))).toBe(groupKey("work/메모"));
    expect(groupKey("")).toBe("");
  });

  it("accepts Hangul and ordinary names, rejects reserved ones", () => {
    expect(nameProblem("회의록 2026")).toBeNull();
    expect(nameProblem("a.b")).toBeNull();
    expect(nameProblem("COM1.txt")).toBe("reserved device name");
    expect(nameProblem("x".repeat(256))).toBe("name too long");
    expect(nameProblem("한".repeat(86))).toBe("name too long");
  });

  it("allows the root only where asked", () => {
    expect(checkGroupPath("", true)).toBe("");
    try {
      checkGroupPath("", false);
      throw new Error("no error");
    } catch (e) {
      expect(isStorageError(e, "invalid-input")).toBe(true);
    }
  });
});
