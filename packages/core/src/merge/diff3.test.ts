import { describe, expect, it } from "vitest";
import { diff3Merge } from "./diff3";

describe("diff3Merge", () => {
  it("merges changes to different lines and keeps every line ending", () => {
    const base = "a\r\nb\r\nc\r\nd\r\n";
    expect(
      diff3Merge({ base, local: "A\r\nb\r\nc\r\nd\r\n", remote: "a\r\nb\r\nc\r\nD\r\n" }),
    ).toBe("A\r\nb\r\nc\r\nD\r\n");
    expect(diff3Merge({ base: "x\ry\n", local: "x\ry\nz", remote: "w\rx\ry\n" })).toBe(
      "w\rx\ry\nz",
    );
  });

  it("takes the one changed side and identical changes", () => {
    expect(diff3Merge({ base: "a\n", local: "a\n", remote: "b\n" })).toBe("b\n");
    expect(diff3Merge({ base: "a\n", local: "b\n", remote: "a\n" })).toBe("b\n");
    expect(diff3Merge({ base: "a\nb\n", local: "a\nX\n", remote: "a\nX\n" })).toBe("a\nX\n");
  });

  it("reports overlapping different changes", () => {
    expect(diff3Merge({ base: "a\nb\n", local: "a\nX\n", remote: "a\nY\n" })).toBeNull();
    expect(diff3Merge({ base: "a\nb\n", local: "a\nX\nb\n", remote: "a\nY\nb\n" })).toBeNull();
  });

  it("keeps Korean and emoji lines byte-exact", () => {
    const base = "한글\n😀\n끝\n";
    expect(diff3Merge({ base, local: "한글!\n😀\n끝\n", remote: "한글\n😀\n끝👩‍💻\n" })).toBe(
      "한글!\n😀\n끝👩‍💻\n",
    );
  });
});
