import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LANGS } from "../src/i18n";
import {
  DEFAULT_SETTINGS,
  LANG_CODES,
  SETTINGS_CORRUPT_KEY,
  SETTINGS_KEY,
  mergeIntoRawText,
  normalizeSettings,
  parseRaw,
} from "../src/settings/schema";
import {
  getSettings,
  resetSettingsStoreForTests,
  setSettings,
  subscribeSettings,
} from "../src/settings/store";

function memoryStorage(init: Record<string, string> = {}): Storage {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: (i: number) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  } as Storage;
}

describe("schema", () => {
  it("lang codes match i18n LANGS", () => {
    expect([...LANG_CODES]).toEqual([...LANGS]);
  });
  it("defaults for empty/missing/corrupt input", () => {
    expect(normalizeSettings({})).toEqual(DEFAULT_SETTINGS);
    expect(parseRaw(null)).toEqual({ raw: {}, corrupt: false });
    expect(parseRaw("{oops")).toEqual({ raw: {}, corrupt: true });
    expect(parseRaw("[1]").corrupt).toBe(true);
    expect(parseRaw("42").corrupt).toBe(true);
  });
  it("rejects bad types and enum junk per field", () => {
    const s = normalizeSettings({ lang: 5, theme: "neon", filenameMode: ["x"] });
    expect(s).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings({ lang: "ko", theme: "dark", filenameMode: "id" })).toEqual({
      lang: "ko",
      theme: "dark",
      filenameMode: "id",
    });
    expect(normalizeSettings({ lang: "ko", theme: "bad" }).lang).toBe("ko");
  });
  it("legacy theme id maps; prototype keys do not", () => {
    expect(normalizeSettings({ theme: "auto" }).theme).toBe("system");
    expect(normalizeSettings({ theme: "constructor" }).theme).toBe("system");
  });
  it("merge keeps unknown keys, null deletes, undefined skipped", () => {
    const out = JSON.parse(
      mergeIntoRawText('{"future":{"a":1},"lang":"en","theme":"dark"}', {
        lang: "ko",
        theme: null,
        x: undefined,
      }),
    );
    expect(out).toEqual({ future: { a: 1 }, lang: "ko" });
  });
});

describe("store", () => {
  beforeEach(() => resetSettingsStoreForTests());
  afterEach(() => vi.unstubAllGlobals());

  it("set merges into stored object, keeps unknown keys, notifies", () => {
    const ls = memoryStorage({ [SETTINGS_KEY]: '{"future":true,"lang":"en"}' });
    vi.stubGlobal("localStorage", ls);
    const fn = vi.fn();
    subscribeSettings(fn);
    setSettings({ theme: "dark" });
    expect(JSON.parse(ls.getItem(SETTINGS_KEY)!)).toEqual({
      future: true,
      lang: "en",
      theme: "dark",
    });
    expect(getSettings().theme).toBe("dark");
    expect(fn).toHaveBeenCalledTimes(1);
  });
  it("corrupt JSON is backed up, not lost", () => {
    const ls = memoryStorage({ [SETTINGS_KEY]: "{broken" });
    vi.stubGlobal("localStorage", ls);
    expect(getSettings()).toEqual(DEFAULT_SETTINGS);
    expect(ls.getItem(SETTINGS_KEY)).toBe("{broken"); // untouched until a write
    expect(ls.getItem(SETTINGS_CORRUPT_KEY)).toBe("{broken");
    setSettings({ lang: "ko" });
    expect(ls.getItem(SETTINGS_CORRUPT_KEY)).toBe("{broken");
    expect(JSON.parse(ls.getItem(SETTINGS_KEY)!)).toEqual({ lang: "ko" });
  });
  it("storage that throws keeps the change in memory", () => {
    const ls = memoryStorage();
    ls.setItem = () => {
      throw new Error("full");
    };
    vi.stubGlobal("localStorage", ls);
    expect(setSettings({ theme: "light" }).theme).toBe("light");
  });
});
