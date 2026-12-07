import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LANGS } from "../src/i18n";
import { normalizeAppearance } from "../src/appearance/appearance";
import {
  DEFAULT_SETTINGS,
  LANG_CODES,
  SETTINGS_CORRUPT_KEY,
  SETTINGS_KEY,
  normalizeSettings,
} from "@postapad/core";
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
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: (i: number) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
}

describe("schema agreement", () => {
  it("lang codes match i18n LANGS", () => {
    expect([...LANG_CODES]).toEqual([...LANGS]);
  });
  it("agrees with the appearance module and the boot script lists", () => {
    for (const raw of [
      { accent: "green", highContrast: true, fontScale: 1.5, theme: "dark" },
      { accent: "x", highContrast: 1, fontScale: 9 },
    ]) {
      const s = normalizeSettings(raw);
      expect(normalizeAppearance(raw)).toEqual({
        theme: s.theme,
        accent: s.accent,
        uiStyle: s.uiStyle,
        highContrast: s.highContrast,
        fontScale: s.fontScale,
      });
    }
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
  it("persists an AI provider without key-shaped extras, and keeps unknown non-AI keys", () => {
    const ls = memoryStorage({ [SETTINGS_KEY]: '{"future":true}' });
    vi.stubGlobal("localStorage", ls);
    const provider = {
      id: "p1",
      name: "P",
      kind: "openai-compatible",
      preset: null,
      baseUrl: "https://llm.example.test/v1",
      model: null,
      rememberKey: false,
      apiKey: "sk-secret",
      token: "t",
      authorization: "Bearer x",
    };
    setSettings({ ai: { enabled: true, providers: [provider], apiKey: "sk-top" } });
    const text = ls.getItem(SETTINGS_KEY)!;
    expect(text).not.toContain("sk-secret");
    expect(text).not.toContain("sk-top");
    expect(text).not.toContain("authorization");
    const stored = JSON.parse(text) as { future: boolean; ai: { providers: { id: string }[] } };
    expect(stored.future).toBe(true);
    expect(stored.ai.providers[0]!.id).toBe("p1");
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
