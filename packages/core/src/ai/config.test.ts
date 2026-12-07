import { describe, expect, it } from "vitest";
import {
  AI_PRESETS,
  DEFAULT_AI_SETTINGS,
  aiConnectOrigins,
  checkEndpoint,
  isAiAvailable,
  normalizeAiSettings,
  normalizeProvider,
  ollamaBaseUrl,
  providerForTask,
  urlInScope,
} from "./config";
import { DEFAULT_SETTINGS, normalizeSettings } from "../settings/schema";

const anthropic = {
  id: "claude",
  name: "Claude",
  kind: "anthropic",
  baseUrl: "https://api.anthropic.com/",
  model: "some-model",
};
const ollama = {
  id: "local",
  name: "Ollama",
  kind: "openai-compatible",
  baseUrl: "http://localhost:11434/v1",
};

describe("ai settings defaults", () => {
  it("is off with no provider, in the app settings too", () => {
    expect(normalizeAiSettings(undefined)).toEqual(DEFAULT_AI_SETTINGS);
    expect(normalizeAiSettings("x")).toEqual(DEFAULT_AI_SETTINGS);
    expect(DEFAULT_SETTINGS.ai).toEqual(DEFAULT_AI_SETTINGS);
    expect(normalizeSettings({}).ai).toEqual(DEFAULT_AI_SETTINGS);
    expect(isAiAvailable(normalizeSettings({}).ai, "web")).toBe(false);
    expect(isAiAvailable(normalizeSettings({}).ai, "desktop")).toBe(false);
  });
  it("returns fresh objects (no shared mutable default)", () => {
    const a = normalizeAiSettings({});
    a.providers.push(normalizeProvider(ollama)!);
    expect(normalizeAiSettings({}).providers).toEqual([]);
    expect(DEFAULT_SETTINGS.ai.providers).toEqual([]);
  });
  it("presets carry no model ids", () => {
    for (const p of AI_PRESETS) expect(Object.keys(p)).not.toContain("model");
  });
});

describe("normalizeAiSettings", () => {
  it("keeps valid providers, drops invalid and duplicate ones", () => {
    const ai = normalizeAiSettings({
      enabled: true,
      providers: [
        anthropic,
        { ...anthropic, name: "dup" },
        { ...ollama, kind: "gemini" },
        { ...ollama, id: "Bad Id" },
        { ...ollama, id: "x", baseUrl: "http://example.com/v1" },
        ollama,
        { id: "agy", kind: "agy-cli", baseUrl: "ignored" },
      ],
      defaultProvider: "missing",
    });
    expect(ai.enabled).toBe(true);
    expect(ai.providers.map((p) => p.id)).toEqual(["claude", "local", "agy"]);
    expect(ai.providers[0]).toEqual({
      id: "claude",
      name: "Claude",
      kind: "anthropic",
      preset: null,
      baseUrl: "https://api.anthropic.com",
      model: "some-model",
      rememberKey: false,
    });
    expect(ai.providers[1]).not.toHaveProperty("maxInputChars");
    expect(ai.providers[1]!.model).toBeNull();
    expect(ai.providers[2]!.baseUrl).toBe("");
    expect(ai.defaultProvider).toBeNull();
  });
  it("never stores a key even if one is present in the raw object", () => {
    const ai = normalizeAiSettings({ providers: [{ ...anthropic, apiKey: "sk-ant-secret" }] });
    expect(JSON.stringify(ai)).not.toContain("sk-ant-secret");
  });
  it("validates tasks, quick access and explore per field", () => {
    const ai = normalizeAiSettings({
      providers: [anthropic],
      defaultProvider: "claude",
      tasks: {
        restyle: { provider: "claude", model: "m" },
        organize: { provider: "gone" },
        links: { provider: "ask" },
        "Bad Key": { provider: "ask" },
        x: 3,
      },
      quickAccess: { contextMenu: true, selection: "yes" },
      explore: "true",
    });
    expect(ai.defaultProvider).toBe("claude");
    expect(ai.tasks).toEqual({
      restyle: { provider: "claude", model: "m" },
      organize: { provider: "default", model: null },
      links: { provider: "ask", model: null },
    });
    expect(ai.quickAccess).toEqual({ contextMenu: true, selection: false });
    expect(ai.explore).toBe(false);
  });
  it("keeps automatic titles off unless the stored value is exactly true", () => {
    expect(normalizeAiSettings({}).autoTitle).toBe(false);
    expect(normalizeAiSettings({ autoTitle: "true" }).autoTitle).toBe(false);
    expect(normalizeAiSettings({ autoTitle: true }).autoTitle).toBe(true);
  });
  it("cleans names", () => {
    const p = normalizeProvider({ ...anthropic, name: "  a\nb  " });
    expect(p?.name).toBe("a b");
    expect(normalizeProvider({ ...anthropic, name: "" })?.name).toBe("claude");
  });
});

describe("checkEndpoint", () => {
  it("normalizes https endpoints", () => {
    expect(checkEndpoint(" HTTPS://API.Example.com:443/v1/ ", "web")).toEqual({
      ok: true,
      url: "https://api.example.com/v1",
      origin: "https://api.example.com",
      scope: "public",
      secure: true,
    });
    const r = checkEndpoint("https://host.example:8443", "web");
    expect(r.ok && r.origin).toBe("https://host.example:8443");
  });
  it("rejects credentials, query, fragment, other schemes and junk", () => {
    expect(checkEndpoint("https://user:pw@x.com", "web")).toEqual({
      ok: false,
      reason: "credentials",
    });
    expect(checkEndpoint("https://x.com/v1?key=abc", "web")).toEqual({
      ok: false,
      reason: "query",
    });
    expect(checkEndpoint("https://x.com/#a", "web")).toEqual({ ok: false, reason: "query" });
    expect(checkEndpoint("ftp://x.com", "web")).toEqual({ ok: false, reason: "scheme" });
    expect(checkEndpoint("javascript:alert(1)", "web").ok).toBe(false);
    expect(checkEndpoint("", "web")).toEqual({ ok: false, reason: "empty" });
    expect(checkEndpoint("https://exa mple.com", "web").ok).toBe(false);
    expect(checkEndpoint("https://x.com:99999", "web").ok).toBe(false);
    expect(checkEndpoint("https://300.1.1.1", "web").ok).toBe(false);
    expect(checkEndpoint("https://bücher.example", "web").ok).toBe(false);
  });
  it("allows plain http only to this computer on the web, and also the local network on desktop", () => {
    for (const u of ["http://localhost:11434/v1", "http://127.0.0.1:1234"])
      expect(checkEndpoint(u, "web")).toMatchObject({ ok: true, scope: "loopback", secure: false });
    expect(checkEndpoint("http://192.168.1.5:11434", "web")).toEqual({
      ok: false,
      reason: "insecure-lan-web",
    });
    expect(checkEndpoint("http://192.168.1.5:11434", "desktop")).toMatchObject({
      ok: true,
      scope: "private",
    });
    expect(checkEndpoint("http://box.local", "desktop")).toMatchObject({
      ok: true,
      scope: "private",
    });
    expect(checkEndpoint("http://api.example.com", "desktop")).toEqual({
      ok: false,
      reason: "insecure-public",
    });
    expect(checkEndpoint("http://8.8.8.8", "desktop")).toEqual({
      ok: false,
      reason: "insecure-public",
    });
  });

  it("on the web, plain http is limited to localhost and 127.0.0.1 (the hosts the CSP admits)", () => {
    for (const u of ["http://[::1]:8080", "http://foo.localhost:1234", "http://127.0.0.2:1234"])
      expect(checkEndpoint(u, "web")).toEqual({ ok: false, reason: "insecure-loopback-web" });
    for (const u of ["http://[::1]:8080", "http://localhost:1234", "http://127.0.0.2:1234"])
      expect(checkEndpoint(u, "desktop")).toMatchObject({ ok: true, scope: "loopback" });
    expect(checkEndpoint("https://foo.localhost", "web")).toMatchObject({ ok: true });
  });

  it("on the desktop, a *.localhost name is an internet name: https only (Node may resolve it through DNS)", () => {
    expect(checkEndpoint("http://foo.localhost:1234", "desktop")).toEqual({
      ok: false,
      reason: "insecure-public",
    });
    expect(checkEndpoint("https://foo.localhost", "desktop")).toMatchObject({
      ok: true,
      scope: "public",
    });
  });

  it("refuses numeric host spellings the URL parser would turn into another address", () => {
    for (const u of [
      "http://134744072",
      "http://0x7f000001",
      "http://0x7f.1",
      "https://1.2.3.04",
      "https://example.0x1",
      "https://example.123",
    ]) {
      expect(checkEndpoint(u, "desktop")).toEqual({ ok: false, reason: "syntax" });
      expect(checkEndpoint(u, "web")).toEqual({ ok: false, reason: "syntax" });
    }
    expect(checkEndpoint("https://3d.example.com", "web").ok).toBe(true);
    expect(checkEndpoint("https://8.8.8.8", "web").ok).toBe(true);
  });

  it("treats single-label names and 100.64.0.0/10 as private", () => {
    for (const u of [
      "http://nas:11434/v1",
      "http://100.64.0.1",
      "http://100.100.5.5:8080",
      "http://100.127.255.254",
    ])
      expect(checkEndpoint(u, "desktop")).toMatchObject({ ok: true, scope: "private" });
    expect(checkEndpoint("http://nas:11434/v1", "web")).toEqual({
      ok: false,
      reason: "insecure-lan-web",
    });
    for (const u of ["http://100.63.255.255", "http://100.128.0.1"])
      expect(checkEndpoint(u, "desktop")).toEqual({ ok: false, reason: "insecure-public" });
    expect(checkEndpoint("https://example.com", "web")).toMatchObject({ scope: "public" });
  });
});

describe("urlInScope", () => {
  it("accepts the base and paths below it only", () => {
    const base = "https://api.example.com/v1";
    expect(urlInScope(base, base)).toBe(true);
    expect(urlInScope(base, `${base}/chat/completions`)).toBe(true);
    expect(urlInScope(base, `${base}?x=1`)).toBe(true);
    expect(urlInScope(base, "https://api.example.com/v10/models")).toBe(false);
    expect(urlInScope(base, "https://api.example.com.evil.com/v1")).toBe(false);
    expect(urlInScope("", "https://x")).toBe(false);
  });
});

describe("gate and network surface", () => {
  it("needs the switch on and a provider usable on this platform", () => {
    const off = normalizeAiSettings({ providers: [anthropic] });
    expect(isAiAvailable(off, "web")).toBe(false);
    const agyOnly = normalizeAiSettings({
      enabled: true,
      providers: [{ id: "a", kind: "agy-cli" }],
    });
    expect(isAiAvailable(agyOnly, "web")).toBe(false);
    expect(isAiAvailable(agyOnly, "desktop", true)).toBe(true);
    expect(isAiAvailable(agyOnly, "desktop")).toBe(false); // the shell does not offer the CLI
    expect(isAiAvailable(agyOnly, "desktop", false)).toBe(false);
    const lan = normalizeAiSettings({
      enabled: true,
      providers: [{ ...ollama, baseUrl: "http://192.168.0.2:11434/v1" }],
    });
    expect(isAiAvailable(lan, "web")).toBe(false);
    expect(isAiAvailable(lan, "desktop")).toBe(true);
  });
  it("lists the origins the web page may contact, none while unavailable", () => {
    const providers = [anthropic, ollama, { ...anthropic, id: "c2" }, { id: "a", kind: "agy-cli" }];
    expect(aiConnectOrigins(normalizeAiSettings({ providers }), "web")).toEqual([]);
    const on = normalizeAiSettings({ enabled: true, providers });
    expect(aiConnectOrigins(on, "web")).toEqual([
      "http://localhost:11434",
      "https://api.anthropic.com",
    ]);
    expect(aiConnectOrigins(on, "desktop")).toEqual([]);
  });
  it("resolves the provider of a task", () => {
    const ai = normalizeAiSettings({
      providers: [anthropic, ollama],
      defaultProvider: "claude",
      tasks: { a: { provider: "local" }, b: { provider: "ask" }, c: { provider: "default" } },
    });
    expect(providerForTask(ai, "a")).toBe("local");
    expect(providerForTask(ai, "b")).toBe("ask");
    expect(providerForTask(ai, "c")).toBe("claude");
    expect(providerForTask(ai, "none")).toBe("claude");
    expect(providerForTask({ ...ai, defaultProvider: null }, "c")).toBe("ask");
    expect(providerForTask(ai, "constructor")).toBe("claude");
  });
});

describe("Ollama providers", () => {
  it("the preset uses the native API", () => {
    const preset = AI_PRESETS.find((p) => p.id === "ollama");
    expect(preset).toMatchObject({ kind: "ollama", baseUrl: "http://localhost:11434" });
  });

  it("moves an Ollama entry added through the OpenAI-compatible endpoint to the native API", () => {
    const p = normalizeProvider({
      id: "spark",
      kind: "openai-compatible",
      preset: "ollama",
      baseUrl: "http://spark:11434/v1/",
    });
    expect(p).toMatchObject({ kind: "ollama", baseUrl: "http://spark:11434", preset: "ollama" });
    // Idempotent: normalizing again changes nothing.
    expect(normalizeProvider(p)).toEqual(p);
  });

  it("keeps other OpenAI-compatible servers as they are", () => {
    const p = normalizeProvider({
      id: "lm",
      kind: "openai-compatible",
      preset: "lm-studio",
      baseUrl: "http://localhost:1234/v1",
    });
    expect(p).toMatchObject({ kind: "openai-compatible", baseUrl: "http://localhost:1234/v1" });
  });
});

describe("ollamaBaseUrl", () => {
  it("drops a trailing /v1 and slashes only", () => {
    expect(ollamaBaseUrl(" http://spark:11434/v1/ ")).toBe("http://spark:11434");
    expect(ollamaBaseUrl("https://x.test/ollama")).toBe("https://x.test/ollama");
    expect(
      normalizeProvider({ id: "o", kind: "ollama", baseUrl: "http://localhost:11434/v1" }),
    ).toMatchObject({ baseUrl: "http://localhost:11434" });
  });
});
