import { beforeEach, describe, expect, it } from "vitest";
import { getSettings, resetSettingsStoreForTests, setSettings } from "./store";

// Settings are the only AI data kept in localStorage. API keys live in the key store (memory or IndexedDB),
// so nothing written here may contain key material.
const KEY_SHAPE = /sk-[A-Za-z0-9_-]{8,}|sk-ant-|Bearer\s|x-api-key|api[_-]?key/i;

function memoryStorage(): Storage & { dump(): string } {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k: string) => m.get(k) ?? null,
    key: (i: number) => [...m.keys()][i] ?? null,
    removeItem: (k: string) => void m.delete(k),
    setItem: (k: string, v: string) => void m.set(k, v),
    dump: () => [...m.values()].join("\n"),
  };
}

describe("settings storage", () => {
  let ls: ReturnType<typeof memoryStorage>;

  beforeEach(() => {
    ls = memoryStorage();
    Object.defineProperty(globalThis, "localStorage", {
      value: ls,
      configurable: true,
      writable: true,
    });
    resetSettingsStoreForTests();
  });

  it("keeps AI provider settings free of key material", () => {
    const ai = getSettings().ai;
    setSettings({
      ai: {
        ...ai,
        enabled: true,
        providers: [
          {
            id: "claude",
            name: "Claude",
            kind: "anthropic",
            preset: "anthropic",
            baseUrl: "https://api.anthropic.com",
            model: "claude-haiku-5-5",
            rememberKey: false,
          },
        ],
      },
    });
    const stored = ls.dump();
    expect(stored).toContain("claude-haiku-5-5");
    expect(stored).not.toMatch(KEY_SHAPE);
  });

  it("rewrites a legacy AI block with key-shaped fields once, on load", () => {
    ls.setItem(
      "postapad:settings",
      JSON.stringify({
        ai: {
          enabled: true,
          providers: [
            {
              id: "claude",
              name: "Claude",
              kind: "anthropic",
              preset: "anthropic",
              baseUrl: "https://api.anthropic.com",
              model: "claude-haiku-5-5",
              rememberKey: false,
              apiKey: "sk-ant-legacy-secret-value",
            },
          ],
        },
      }),
    );
    expect(ls.dump()).toMatch(KEY_SHAPE);
    getSettings();
    expect(ls.dump()).not.toMatch(KEY_SHAPE);
    expect(ls.dump()).toContain("claude-haiku-5-5");
  });

  it("writes only the share fields a patch names, so turning receiving on keeps the relays", () => {
    setSettings({ share: { relays: [{ url: "wss://relay.example/", enabled: true }] } });
    setSettings({ share: { receive: true } });
    expect(getSettings().share).toEqual({
      relays: [{ url: "wss://relay.example/", enabled: true }],
      receive: true,
    });
    setSettings({ share: { relays: [] } });
    expect(getSettings().share.receive).toBe(true);
    resetSettingsStoreForTests();
    expect(getSettings().share).toEqual({ relays: [], receive: true });
  });
});
