import { describe, expect, it } from "vitest";
import type { SecretStore } from "../ai/secret-store";
import { createRelayTokens, relayTokenName, validRelayToken } from "./relay-tokens";

function memorySecrets(): SecretStore & { names(): string[]; raw(): string } {
  const m = new Map<string, string>();
  return {
    has: async (n) => m.has(n),
    get: async (n) => m.get(n) ?? null,
    set: async (n, v) => void m.set(n, v),
    remove: async (n) => void m.delete(n),
    names: () => [...m.keys()],
    raw: () => JSON.stringify([...m.entries()]),
  };
}

describe("relay tokens", () => {
  it("accepts only tokens the relay protocol can carry", () => {
    expect(validRelayToken("abc123_-.~")).toBe(true);
    expect(validRelayToken("")).toBe(false);
    expect(validRelayToken("has space")).toBe(false);
    expect(validRelayToken("tab\t")).toBe(false);
    expect(validRelayToken("한글")).toBe(false);
    expect(validRelayToken("x".repeat(256))).toBe(true);
    expect(validRelayToken("x".repeat(257))).toBe(false);
  });

  it("names the entry by relay origin and path, ignoring a trailing slash, and refuses non-relay addresses", () => {
    expect(relayTokenName("wss://r.example")).toBe(relayTokenName("wss://r.example/"));
    expect(relayTokenName("wss://r.example/a")).not.toBe(relayTokenName("wss://r.example/b"));
    expect(relayTokenName("https://r.example")).toBeNull();
    expect(relayTokenName("wss://user:pw@r.example")).toBeNull();
  });

  it("stores a token in the key store, serves it from memory after load, and removes it", async () => {
    const secrets = memorySecrets();
    const tokens = createRelayTokens(secrets);
    expect(await tokens.set("wss://r.example/", "  s3cret-token  ")).toBe(true);
    expect(tokens.get("wss://r.example")).toBe("s3cret-token");
    expect(await tokens.has("wss://r.example")).toBe(true);

    // A new page: nothing in memory until load() reads the store.
    const again = createRelayTokens(secrets);
    expect(again.get("wss://r.example")).toBeUndefined();
    await again.load(["wss://r.example", "wss://other.example"]);
    expect(again.get("wss://r.example")).toBe("s3cret-token");
    expect(again.get("wss://other.example")).toBeUndefined();

    await again.remove("wss://r.example");
    expect(again.get("wss://r.example")).toBeUndefined();
    expect(await again.has("wss://r.example")).toBe(false);
    expect(secrets.names()).toEqual([]);
  });

  it("refuses an invalid token without storing anything", async () => {
    const secrets = memorySecrets();
    const tokens = createRelayTokens(secrets);
    expect(await tokens.set("wss://r.example", "two words")).toBe(false);
    expect(await tokens.set("https://r.example", "token")).toBe(false);
    expect(secrets.names()).toEqual([]);
  });

  it("reads an unreadable store as no token and never rejects", async () => {
    const broken: SecretStore = {
      has: async () => false,
      get: async () => {
        throw new Error("denied");
      },
      set: async () => undefined,
      remove: async () => undefined,
    };
    const tokens = createRelayTokens(broken);
    await expect(tokens.load(["wss://r.example"])).resolves.toBeUndefined();
    expect(tokens.get("wss://r.example")).toBeUndefined();
  });
});
