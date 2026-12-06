import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without type declarations
import { buildNotes } from "./release-shell-notes.mjs";

const entries = [
  { version: "0.2.0", date: "2026-12-07", en: "English text.", ko: "한국어 본문." },
  { version: "0.1.0", date: "2026-12-06", en: "Old.", ko: "이전." },
];

describe("release-shell-notes", () => {
  it("uses the newest entry, English first, with the SmartScreen hint in both languages", () => {
    const body: string = buildNotes(entries, "0.2.0");
    expect(body.indexOf("English text.")).toBeGreaterThan(-1);
    expect(body.indexOf("한국어 본문.")).toBeGreaterThan(body.indexOf("English text."));
    expect(body).toContain("More info > Run anyway");
    expect(body).toContain("추가 정보 > 실행");
    expect(body).not.toContain("Old.");
  });

  it("refuses a version that is not the newest entry", () => {
    expect(() => buildNotes(entries, "0.1.0")).toThrow(/expected 0.1.0/);
    expect(() => buildNotes([], "0.1.0")).toThrow(/missing/);
  });
});
