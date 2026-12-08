import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetSettingsStoreForTests } from "../settings/store";

const shell = vi.hoisted(() => ({ relay: true }));
vi.mock("../platform/shell-features", () => ({
  shellAllowsRelay: () => shell.relay,
  shellAllowsCamera: () => true,
}));

function memoryStorage(): Storage {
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
  };
}

beforeEach(() => {
  shell.relay = true;
  Object.defineProperty(globalThis, "localStorage", {
    value: memoryStorage(),
    configurable: true,
    writable: true,
  });
  resetSettingsStoreForTests();
});

describe("relay list", () => {
  it("is empty by default, so no relay address is admitted", async () => {
    const r = await import("./relays");
    expect(r.relayList()).toEqual([]);
    expect(r.enabledRelayUrls()).toEqual([]);
  });

  it("adds a valid relay switched off and admits it only once enabled", async () => {
    const r = await import("./relays");
    expect(r.addRelay(" wss://relay.example.com/ws ")).toBe("added");
    expect(r.relayList()).toEqual([{ url: "wss://relay.example.com/ws", enabled: false }]);
    expect(r.enabledRelayUrls()).toEqual([]);
    r.setRelayEnabled("wss://relay.example.com/ws", true);
    expect(r.enabledRelayUrls()).toEqual(["wss://relay.example.com/ws"]);
    r.setRelayEnabled("wss://relay.example.com/ws", false);
    expect(r.enabledRelayUrls()).toEqual([]);
  });

  it("refuses addresses the connect lock would not admit", async () => {
    const r = await import("./relays");
    for (const bad of [
      "",
      "relay.example.com",
      "https://relay.example.com",
      "ws://relay.example.com",
      "wss://user:pw@relay.example.com",
      "wss://relay.example.com/?token=1",
      "wss://relay.example.com/#x",
    ])
      expect(r.addRelay(bad), bad).toBe("invalid");
    expect(r.addRelay("ws://localhost:8787")).toBe("added");
    expect(r.relayList()).toHaveLength(1);
  });

  it("rejects duplicates and a full list, and removes a relay", async () => {
    const r = await import("./relays");
    expect(r.addRelay("wss://a.example")).toBe("added");
    expect(r.addRelay("wss://a.example/")).toBe("duplicate");
    for (let i = 0; i < 7; i++) r.addRelay(`wss://r${i}.example`);
    expect(r.addRelay("wss://one-more.example")).toBe("full");
    r.removeRelay("wss://a.example/");
    expect(r.relayList()).toHaveLength(7);
  });

  it("admits nothing on a desktop shell that blocks relay sockets", async () => {
    const r = await import("./relays");
    r.addRelay("wss://a.example");
    r.setRelayEnabled("wss://a.example/", true);
    shell.relay = false;
    expect(r.enabledRelayUrls()).toEqual([]);
  });

  it("asks about a host once", async () => {
    const r = await import("./relays");
    expect(r.hostConfirmed("wss://h.example/")).toBe(false);
    r.confirmHost("wss://h.example/");
    expect(r.hostConfirmed("wss://h.example/x")).toBe(true);
  });
});
