import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without type declarations
import { assetNames, buildNotes } from "./release-shell-notes.mjs";

const entries = [
  { version: "0.2.0", date: "2026-12-07", en: "English text.", ko: "한국어 본문." },
  { version: "0.1.0", date: "2026-12-06", en: "Old.", ko: "이전." },
];

describe("release-shell-notes", () => {
  it("uses the newest entry, English first, with the unsigned-installer hints in both languages", () => {
    const body: string = buildNotes(entries, "0.2.0");
    expect(body.indexOf("English text.")).toBeGreaterThan(-1);
    expect(body.indexOf("한국어 본문.")).toBeGreaterThan(body.indexOf("English text."));
    const [en, ko] = body.split("\n---\n") as [string, string];
    expect(en).toContain("**More info**, then **Run anyway**");
    expect(en).toContain("**Open Anyway**");
    expect(ko).toContain("**추가 정보**를 누른 뒤 **실행**");
    expect(ko).toContain("**그래도 열기**");
    expect(body).not.toContain("Old.");
  });

  it("names every installer the release uploads, in both languages", () => {
    const body: string = buildNotes(entries, "0.2.0");
    const names = Object.values(assetNames("0.2.0") as Record<string, string>);
    expect(names).toEqual([
      "Postapad-Setup-0.2.0.exe",
      "Postapad-0.2.0-mac-arm64.dmg",
      "Postapad-0.2.0-mac-x64.dmg",
      "Postapad-0.2.0-linux-amd64.deb",
      "Postapad-0.2.0-linux-x86_64.rpm",
      "Postapad-0.2.0-linux-x86_64.AppImage",
    ]);
    const [en, ko] = body.split("\n---\n") as [string, string];
    for (const n of names) {
      expect(en).toContain(n);
      expect(ko).toContain(n);
    }
  });

  it("refuses a version that is not the newest entry", () => {
    expect(() => buildNotes(entries, "0.1.0")).toThrow(/expected 0.1.0/);
    expect(() => buildNotes([], "0.1.0")).toThrow(/missing/);
  });
});
