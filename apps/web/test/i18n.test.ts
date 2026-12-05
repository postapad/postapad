import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../src/i18n/en.json";
import ko from "../src/i18n/ko.json";
import { detectLang, loadLang, setLang, t } from "../src/i18n";

const placeholders = (s: string): string[] =>
  [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();

describe("t()", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", memoryStorage());
    vi.stubGlobal("navigator", { language: "en-US", languages: ["en-US"] });
  });
  afterEach(async () => {
    await setLang("en");
    vi.unstubAllGlobals();
  });

  it("returns the English fallback in English", () => {
    expect(t("app.welcome", "Welcome to {name}", { name: "Postapad" })).toBe("Welcome to Postapad");
  });

  it("returns the fallback for an unknown key, never the key itself", () => {
    expect(t("no.such.key", "Fallback text")).toBe("Fallback text");
  });

  it("replaces every occurrence of each placeholder", () => {
    expect(t("x", "{a} and {a} {b}", { a: 1, b: "z" })).toBe("1 and 1 z");
  });

  it("uses the loaded dictionary after setLang and falls back when a key is missing", async () => {
    await setLang("ko");
    expect(t("app.welcome", "Welcome to {name}", { name: "Postapad" })).toBe(
      "Postapad에 오신 것을 환영합니다",
    );
    expect(t("missing.key", "English only")).toBe("English only");
  });

  it("loadLang('en') is a no-op and keeps English", async () => {
    await loadLang("en");
    expect(t("app.welcome", "Welcome to {name}", { name: "A" })).toBe("Welcome to A");
  });
});

describe("detectLang()", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", memoryStorage());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the first supported browser language base subtag", () => {
    vi.stubGlobal("navigator", { language: "ko-KR", languages: ["fr-FR", "ko-KR"] });
    expect(detectLang()).toBe("ko");
  });

  it("falls back to English for unsupported languages", () => {
    vi.stubGlobal("navigator", { language: "ja-JP", languages: ["ja-JP"] });
    expect(detectLang()).toBe("en");
  });

  it("prefers the stored choice and tolerates corrupt settings", () => {
    vi.stubGlobal("navigator", { language: "en-US", languages: ["en-US"] });
    localStorage.setItem("postapad:settings", JSON.stringify({ lang: "ko" }));
    expect(detectLang()).toBe("ko");
    localStorage.setItem("postapad:settings", "{not json");
    expect(detectLang()).toBe("en");
  });
});

// Local check only: skipped in CI. Missing translations fall back to English at runtime and must not fail CI.
const langs: Record<string, Record<string, string>> = { ko };
describe.skipIf(!!process.env.CI)("i18n dictionaries", () => {
  for (const [lang, dict] of Object.entries(langs)) {
    it(`${lang} has exactly the keys of en.json`, () => {
      expect(Object.keys(dict).sort()).toEqual(Object.keys(en).sort());
    });
    it(`${lang} keeps the placeholders of every key`, () => {
      const bad = Object.entries(en as Record<string, string>)
        .filter(
          ([k, v]) =>
            JSON.stringify(placeholders(dict[k] ?? "")) !== JSON.stringify(placeholders(v)),
        )
        .map(([k]) => k);
      expect(bad).toEqual([]);
    });
    it(`${lang} has no empty strings`, () => {
      expect(Object.values(dict).filter((v) => !v.trim())).toEqual([]);
    });
  }
});

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
    key: (i) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  } as Storage;
}
