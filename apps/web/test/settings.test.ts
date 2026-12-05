import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LANGS } from "../src/i18n";
import { ACCENTS, normalizeAppearance } from "../src/appearance/appearance";
import {
  ACCENT_IDS,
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
  it("defaults the file naming to the plain title strategy", () => {
    expect(DEFAULT_SETTINGS.filenameMode).toBe("title");
    expect(normalizeSettings({}).filenameMode).toBe("title");
  });
  it("rejects bad types and enum junk per field", () => {
    const s = normalizeSettings({ lang: 5, theme: "neon", filenameMode: ["x"] });
    expect(s).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings({ lang: "ko", theme: "dark", filenameMode: "id" })).toEqual({
      ...DEFAULT_SETTINGS,
      lang: "ko",
      theme: "dark",
      filenameMode: "id",
    });
    expect(normalizeSettings({ lang: "ko", theme: "bad" }).lang).toBe("ko");
  });
  it("ui scale, sidebar width and visibility are validated per field", () => {
    expect(normalizeSettings({ uiScale: 1.25 }).uiScale).toBe(1.25);
    expect(normalizeSettings({ uiScale: 1.3 }).uiScale).toBe(1);
    expect(normalizeSettings({ uiScale: "2" }).uiScale).toBe(1);
    expect(normalizeSettings({ sidebarWidth: 9999 }).sidebarWidth).toBe(520);
    expect(normalizeSettings({ sidebarWidth: 10 }).sidebarWidth).toBe(180);
    expect(normalizeSettings({ sidebarWidth: NaN }).sidebarWidth).toBe(260);
    expect(normalizeSettings({ sidebarVisible: false }).sidebarVisible).toBe(false);
    expect(normalizeSettings({ sidebarVisible: "no" }).sidebarVisible).toBe(true);
  });
  it("accent, high contrast and text size are validated per field", () => {
    const d = DEFAULT_SETTINGS;
    expect([d.accent, d.highContrast, d.fontScale]).toEqual(["blue", false, 1]);
    expect(normalizeSettings({ accent: "rose" }).accent).toBe("rose");
    expect(normalizeSettings({ accent: "pink" }).accent).toBe("blue");
    expect(normalizeSettings({ accent: 3 }).accent).toBe("blue");
    expect(normalizeSettings({ highContrast: true }).highContrast).toBe(true);
    expect(normalizeSettings({ highContrast: "yes" }).highContrast).toBe(false);
    expect(normalizeSettings({ fontScale: 1.25 }).fontScale).toBe(1.25);
    expect(normalizeSettings({ fontScale: 0.8 }).fontScale).toBe(0.8);
    expect(normalizeSettings({ fontScale: 2 }).fontScale).toBe(2);
    for (const bad of [0.5, 3, NaN, Infinity, "1.5", null])
      expect(normalizeSettings({ fontScale: bad }).fontScale).toBe(1);
  });
  it("agrees with the appearance module and the boot script lists", () => {
    expect([...ACCENT_IDS]).toEqual([...ACCENTS]);
    for (const raw of [
      { accent: "green", highContrast: true, fontScale: 1.5, theme: "dark" },
      { accent: "x", highContrast: 1, fontScale: 9 },
    ]) {
      const s = normalizeSettings(raw);
      expect(normalizeAppearance(raw)).toEqual({
        theme: s.theme,
        accent: s.accent,
        highContrast: s.highContrast,
        fontScale: s.fontScale,
      });
    }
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

describe("noteSort", () => {
  it("accepts the known orders and falls back to modified", () => {
    expect(normalizeSettings({ noteSort: "title" }).noteSort).toBe("title");
    expect(normalizeSettings({ noteSort: "created" }).noteSort).toBe("created");
    expect(normalizeSettings({ noteSort: "size" }).noteSort).toBe("modified");
  });
});
