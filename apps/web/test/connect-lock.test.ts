// The startup connect lock: one extra policy that admits only the origins opted-in features list.
// A tiny document stand-in is enough: the lock only creates one <meta> and appends it to <head>.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  connectLockPolicy,
  connectLocked,
  connectOrigins,
  lockConnect,
  needsReloadFor,
  registerConnectOrigins,
  resetConnectLockForTests,
} from "../src/net/connect-lock";

interface FakeMeta {
  httpEquiv: string;
  content: string;
  dataset: Record<string, string>;
}
let appended: FakeMeta[] = [];
const metas = () => appended.filter((m) => m.dataset.postapad === "connect-lock");

beforeEach(() => {
  appended = [];
  vi.stubGlobal("document", {
    createElement: (): FakeMeta => ({ httpEquiv: "", content: "", dataset: {} }),
    head: { append: (m: FakeMeta) => appended.push(m) },
  });
});

afterEach(() => {
  resetConnectLockForTests();
  vi.unstubAllGlobals();
});

describe("connect lock", () => {
  it("admits only the own origin when no feature is registered", () => {
    lockConnect();
    expect(metas()).toHaveLength(1);
    expect(metas()[0]!.content).toBe("connect-src 'self'");
    expect(connectLocked()).toBe(true);
  });

  it("composes the origins of every registered feature, sorted and unique, in one policy", () => {
    registerConnectOrigins("ai", () => ["https://b.example", "http://localhost:11434"]);
    registerConnectOrigins("git", () => ["https://api.github.com", "https://b.example"]);
    expect(connectOrigins()).toEqual([
      "http://localhost:11434",
      "https://api.github.com",
      "https://b.example",
    ]);
    lockConnect();
    lockConnect();
    expect(metas()).toHaveLength(1);
    expect(metas()[0]!.content).toBe(
      connectLockPolicy(["http://localhost:11434", "https://api.github.com", "https://b.example"]),
    );
  });

  it("asks for a reload only for an origin that was not admitted at startup", () => {
    let origins = ["https://a.example"];
    registerConnectOrigins("ai", () => origins);
    expect(needsReloadFor("https://a.example")).toBe(false); // not locked yet: nothing to reload
    lockConnect();
    origins = ["https://a.example", "https://new.example"];
    expect(needsReloadFor("https://a.example")).toBe(false);
    expect(needsReloadFor("https://new.example")).toBe(true);
  });
});

describe("connect lock and the git backup", () => {
  it("does not admit GitHub while no repository is connected, and does once the startup flag is on", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    const { startConnectLock } = await import("../src/net/connect-lock");
    const { setGitOriginWanted } = await import("../src/git/origin-flag");
    startConnectLock("web");
    expect(metas()[0]!.content).toBe("connect-src 'self'");
    expect(needsReloadFor("https://api.github.com")).toBe(true);
    resetConnectLockForTests();
    appended = [];
    setGitOriginWanted(true);
    startConnectLock("web");
    expect(metas()[0]!.content).toBe("connect-src 'self' https://api.github.com");
    expect(needsReloadFor("https://api.github.com")).toBe(false);
    setGitOriginWanted(false);
    expect([...store.keys()]).toEqual([]);
  });

  it("never lists GitHub on the desktop, where main makes those calls", async () => {
    const { startConnectLock } = await import("../src/net/connect-lock");
    startConnectLock("desktop");
    expect(metas()[0]!.content).not.toContain("api.github.com");
  });
});

describe("connect lock and the AI web search server", () => {
  const ai = (web: Record<string, unknown>) => ({
    enabled: true,
    providers: [
      { id: "p", name: "P", kind: "anthropic", baseUrl: "https://api.example.test", model: "m" },
    ],
    web,
  });

  it("admits the search server only while web search is on, on the web", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    const { startConnectLock } = await import("../src/net/connect-lock");
    const { setSettings, resetSettingsStoreForTests } = await import("../src/settings/store");
    setSettings({
      ai: ai({ enabled: false, mode: "endpoint", endpoint: "https://s.example.test" }),
    });
    startConnectLock("web");
    expect(metas()[0]!.content).toBe("connect-src 'self' https://api.example.test");
    resetConnectLockForTests();
    appended = [];
    setSettings({
      ai: ai({ enabled: true, mode: "endpoint", endpoint: "https://s.example.test" }),
    });
    startConnectLock("web");
    expect(metas()[0]!.content).toBe(
      "connect-src 'self' https://api.example.test https://s.example.test",
    );
    resetConnectLockForTests();
    appended = [];
    startConnectLock("desktop");
    expect(metas()[0]!.content).toBe("connect-src 'self'");
    resetSettingsStoreForTests();
  });
});

describe("connect lock and plugin network grants", () => {
  const granted = () => {
    const store = new Map<string, string>([["postapad:plugin-net", '["https://a.example"]']]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
  };
  const desktop = (plugins: boolean) =>
    vi.stubGlobal("postapadDesktop", {
      shellApi: 8,
      os: "windows",
      backend: {},
      vault: {},
      ...(plugins ? { plugins: { declareNet: () => Promise.resolve() } } : {}),
    });

  it("admits the granted origins on the web", async () => {
    granted();
    const { startConnectLock } = await import("../src/net/connect-lock");
    startConnectLock("web");
    expect(metas()[0]!.content).toBe("connect-src 'self' https://a.example wss://a.example");
  });

  it("admits them on the desktop only when the shell has plugin support (its filter admits the same)", async () => {
    granted();
    const { startConnectLock } = await import("../src/net/connect-lock");
    desktop(true);
    startConnectLock("desktop");
    expect(metas()[0]!.content).toBe("connect-src 'self' https://a.example wss://a.example");
    resetConnectLockForTests();
    appended = [];
    desktop(false);
    startConnectLock("desktop");
    expect(metas()[0]!.content).toBe("connect-src 'self'");
  });
});
