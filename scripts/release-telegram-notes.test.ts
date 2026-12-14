import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without type declarations
import { buildNotes } from "./release-telegram-notes.mjs";

const entries = [
  { version: "0.2.0", date: "2026-12-20", en: "English text.", ko: "한국어 본문." },
  { version: "0.1.0", date: "2026-12-14", en: "Old.", ko: "이전." },
];

describe("release-telegram-notes", () => {
  it("uses the newest entry, English first, with the image in both languages", () => {
    const body: string = buildNotes(entries, "0.2.0");
    expect(body.indexOf("한국어 본문.")).toBeGreaterThan(body.indexOf("English text."));
    const [en, ko] = body.split("\n---\n") as [string, string];
    expect(en).toContain("ghcr.io/postapad/postapad-telegram:0.2.0");
    expect(ko).toContain("ghcr.io/postapad/postapad-telegram:0.2.0");
    expect(body).not.toContain("Old.");
  });

  it("refuses a version that is not the newest entry", () => {
    expect(() => buildNotes(entries, "0.1.0")).toThrow(/expected 0.1.0/);
    expect(() => buildNotes([], "0.1.0")).toThrow(/missing/);
  });
});
