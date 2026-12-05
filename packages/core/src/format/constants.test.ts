import { describe, expect, it } from "vitest";
import {
  BOM,
  DATE_TIME_PATTERN,
  DEFAULT_FILENAME_STRATEGY,
  DEFAULT_NOTE_COLOR,
  DEFAULT_NOTE_SHAPE,
  FILENAME_FORBIDDEN_CHARS,
  FILENAME_STRATEGIES,
  FORMAT_VERSION,
  NOTE_COLORS,
  NOTE_KEYS,
  NOTE_SHAPES,
  REQUIRED_WRITE_KEYS,
  ULID_LENGTH,
  ULID_PATTERN,
  collisionSuffix,
} from "./index";

describe("format v1 constants", () => {
  it("is version 1", () => {
    expect(FORMAT_VERSION).toBe(1);
  });

  it("BOM is the single code unit U+FEFF", () => {
    expect(BOM).toBe("\uFEFF");
    expect(BOM).toHaveLength(1);
  });

  it("has unique keys in canonical order, id first and postapad last", () => {
    expect(new Set(NOTE_KEYS).size).toBe(NOTE_KEYS.length);
    expect(NOTE_KEYS[0]).toBe("id");
    expect(NOTE_KEYS[NOTE_KEYS.length - 1]).toBe("postapad");
    expect(NOTE_KEYS).not.toContain("group");
    for (const k of REQUIRED_WRITE_KEYS) expect(NOTE_KEYS).toContain(k);
  });

  it("defaults are members of their sets", () => {
    expect(NOTE_COLORS[0]).toBe(DEFAULT_NOTE_COLOR);
    expect(NOTE_SHAPES[0]).toBe(DEFAULT_NOTE_SHAPE);
    expect(FILENAME_STRATEGIES).toContain(DEFAULT_FILENAME_STRATEGY);
  });

  it("matches ULIDs case-insensitively and rejects non-ULIDs", () => {
    const id = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
    expect(id).toHaveLength(ULID_LENGTH);
    expect(ULID_PATTERN.test(id)).toBe(true);
    expect(ULID_PATTERN.test(id.toLowerCase())).toBe(true);
    expect(ULID_PATTERN.test("81JFD3Q8ZK7W2N5V9XGMRT4B6C")).toBe(false); // first char > 7
    expect(ULID_PATTERN.test("01JFD3Q8ZK7W2N5V9XGMRT4B6U")).toBe(false); // U not in alphabet
    expect(ULID_PATTERN.test("01JFD3Q8ZK7W2N5V9XGMRT4B6")).toBe(false); // too short
  });

  it("matches RFC 3339 date-times with offset only", () => {
    expect(DATE_TIME_PATTERN.test("2026-12-05T13:20:00+09:00")).toBe(true);
    expect(DATE_TIME_PATTERN.test("2026-12-05T04:20:00Z")).toBe(true);
    expect(DATE_TIME_PATTERN.test("2026-12-05T04:20:00.123Z")).toBe(true);
    expect(DATE_TIME_PATTERN.test("2026-12-05T13:20:00")).toBe(false);
    expect(DATE_TIME_PATTERN.test("2026-12-05")).toBe(false);
  });

  it("finds forbidden file name characters but not Hangul", () => {
    expect(FILENAME_FORBIDDEN_CHARS.test("a/b")).toBe(true);
    expect(FILENAME_FORBIDDEN_CHARS.test("tab\there")).toBe(true);
    expect(FILENAME_FORBIDDEN_CHARS.test("장보기 메모 (2)")).toBe(false);
  });

  it("formats collision suffixes", () => {
    expect(collisionSuffix(2)).toBe(" (2)");
  });
});
