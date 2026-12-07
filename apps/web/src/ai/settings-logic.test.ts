import { describe, expect, it } from "vitest";
import {
  createFakeTransport,
  isAiAvailable,
  newAiSettings,
  sseText,
  type AiProviderConfig,
  type AiSettings,
} from "@postapad/core";
import { createAiRuntime } from "./runtime";
import type { SecretStore } from "./secret-store";
import {
  aiErrorText,
  buildAgyProvider,
  buildProvider,
  disclosureHosts,
  editProvider,
  endpointReasonText,
  formPresets,
  listProviderModels,
  originsNeedingReload,
  probeErrorText,
  providerNeedsReload,
  testProvider,
  withDefaultProvider,
  withEnabled,
  withProvider,
  withTaskPref,
  withProviderPatch,
  withoutProvider,
} from "./settings-logic";

const secrets = (): SecretStore => {
  const m = new Map<string, string>();
  return {
    has: (n) => Promise.resolve(m.has(n)),
    get: (n) => Promise.resolve(m.get(n) ?? null),
    set: (n, v) => Promise.resolve(void m.set(n, v)),
    remove: (n) => Promise.resolve(void m.delete(n)),
  };
};
const form = (presetId: string, baseUrl: string, name = "") => ({ presetId, name, baseUrl });

function added(ai: AiSettings, presetId: string, baseUrl: string): AiSettings {
  const r = buildProvider(ai, form(presetId, baseUrl), "web");
  if (!r.ok) throw new Error(r.text);
  return withProvider(ai, r.provider);
}

describe("buildProvider", () => {
  it("offers the five presets in order", () => {
    expect(formPresets().map((p) => p.id)).toEqual([
      "anthropic",
      "openai",
      "custom",
      "ollama",
      "lm-studio",
    ]);
  });

  it("builds a provider with no key, no model and remember off", () => {
    const r = buildProvider(newAiSettings(), form("openai", "https://api.openai.com/v1/"), "web");
    expect(r).toMatchObject({
      ok: true,
      provider: {
        id: "openai",
        kind: "openai-compatible",
        baseUrl: "https://api.openai.com/v1",
        model: null,
        rememberKey: false,
        preset: "openai",
      },
    });
  });

  it("gives a second provider of the same preset a fresh id", () => {
    const ai = added(
      added(newAiSettings(), "ollama", "http://localhost:11434/v1"),
      "ollama",
      "http://127.0.0.1:11434/v1",
    );
    expect(ai.providers.map((p) => p.id)).toEqual(["ollama", "ollama-2"]);
  });

  it("gives an Ollama provider the server root, also when /v1 was pasted", () => {
    const r = buildProvider(newAiSettings(), form("ollama", "http://localhost:11434/v1/"), "web");
    expect(r).toMatchObject({
      ok: true,
      provider: { kind: "ollama", baseUrl: "http://localhost:11434", preset: "ollama" },
    });
  });

  it("explains a plain-http LAN address on the web and accepts it on the desktop", () => {
    const web = buildProvider(newAiSettings(), form("custom", "http://192.168.1.5:8080/v1"), "web");
    expect(web).toMatchObject({ ok: false, reason: "insecure-lan-web" });
    if (!web.ok) expect(web.text).toMatch(/desktop app or an https address/);
    expect(
      buildProvider(newAiSettings(), form("custom", "http://192.168.1.5:8080/v1"), "desktop").ok,
    ).toBe(true);
  });

  it("refuses bad addresses with a reason for every kind", () => {
    for (const [url, reason] of [
      ["", "empty"],
      ["ftp://x.test", "scheme"],
      ["https://u:p@x.test", "credentials"],
      ["https://x.test/v1?key=1", "query"],
      ["http://example.com", "insecure-public"],
      ["http://[::1]:11434", "insecure-loopback-web"],
      ["not a url", "syntax"],
    ] as const) {
      const r = buildProvider(newAiSettings(), form("custom", url), "web");
      expect(r).toMatchObject({ ok: false, reason });
      if (!r.ok) expect(r.text.length).toBeGreaterThan(5);
    }
  });

  it("stops at the provider limit", () => {
    let ai = newAiSettings();
    for (let i = 0; i < 20; i++) ai = added(ai, "custom", `https://h${i}.example.test/v1`);
    expect(buildProvider(ai, form("custom", "https://more.example.test"), "web")).toMatchObject({
      ok: false,
      reason: "limit",
    });
  });

  it("names the provider after the preset when the name is empty", () => {
    const r = buildProvider(newAiSettings(), form("ollama", "http://localhost:11434/v1"), "web");
    expect(r.ok && r.provider.name).toBe("Ollama");
  });
});

describe("settings updates", () => {
  const two = (): AiSettings =>
    added(
      added(newAiSettings(), "ollama", "http://localhost:11434/v1"),
      "openai",
      "https://api.openai.com/v1",
    );

  it("removing a provider clears the default and per-skill choices that named it", () => {
    let ai = withDefaultProvider(two(), "ollama");
    ai = {
      ...ai,
      tasks: {
        organize: { provider: "ollama", model: "x" },
        other: { provider: "ask", model: null },
      },
    };
    const out = withoutProvider(ai, "ollama");
    expect(out.providers.map((p) => p.id)).toEqual(["openai"]);
    expect(out.defaultProvider).toBeNull();
    expect(out.tasks.organize).toEqual({ provider: "default", model: null });
    expect(out.tasks.other).toEqual({ provider: "ask", model: null });
  });

  it("the default must be a known provider; null means ask each time", () => {
    expect(withDefaultProvider(two(), "nope").defaultProvider).toBeNull();
    expect(withDefaultProvider(two(), "openai").defaultProvider).toBe("openai");
    expect(
      withDefaultProvider(withDefaultProvider(two(), "openai"), null).defaultProvider,
    ).toBeNull();
  });

  it("patches one provider only and leaves the rest of the settings alone", () => {
    const out = withProviderPatch(withEnabled(two(), true), "openai", {
      model: "m1",
      rememberKey: true,
    });
    expect(out.enabled).toBe(true);
    expect(out.providers.find((p) => p.id === "openai")).toMatchObject({
      model: "m1",
      rememberKey: true,
    });
    expect(out.providers.find((p) => p.id === "ollama")).toMatchObject({
      model: null,
      rememberKey: false,
    });
  });
});

describe("disclosure and reload", () => {
  it("names the default provider's host, else every usable host", () => {
    const ai = withEnabled(
      added(
        added(newAiSettings(), "ollama", "http://localhost:11434/v1"),
        "openai",
        "https://api.openai.com/v1",
      ),
      true,
    );
    expect(disclosureHosts(ai, "web")).toEqual(["localhost:11434", "api.openai.com"]);
    expect(disclosureHosts(withDefaultProvider(ai, "openai"), "web")).toEqual(["api.openai.com"]);
    expect(disclosureHosts(newAiSettings(), "web")).toEqual([]);
  });

  it("lists the origins the lock did not admit", () => {
    expect(
      originsNeedingReload(["https://a.test", "https://b.test"], (o) => o === "https://b.test"),
    ).toEqual(["https://b.test"]);
  });
});

describe("messages", () => {
  it("has a text for every error kind", () => {
    for (const k of [
      "config",
      "auth",
      "permission",
      "not-found",
      "rate-limit",
      "overloaded",
      "timeout",
      "network",
      "blocked",
      "context-length",
      "refusal",
      "http",
      "bad-response",
      "aborted",
      "cli",
      "unsupported",
    ] as const) {
      expect(aiErrorText(k).length).toBeGreaterThan(3);
    }
    expect(endpointReasonText("insecure-lan-web", "web")).toMatch(/https address/);
  });
});

describe("probes", () => {
  const provider = (over: Partial<AiProviderConfig> = {}): AiProviderConfig => ({
    id: "p",
    name: "p",
    kind: "openai-compatible",
    preset: null,
    baseUrl: "https://api.example.com/v1",
    model: "m",
    rememberKey: false,
    ...over,
  });
  const on = (p: AiProviderConfig): AiSettings => ({
    ...newAiSettings(),
    enabled: true,
    providers: [p],
  });
  const runtimeWith = (ai: AiSettings, transport: ReturnType<typeof createFakeTransport>) =>
    createAiRuntime({
      settings: () => ai,
      platform: { kind: "web", secrets: secrets() },
      transport: transport.transport,
      retry: { sleep: () => Promise.resolve(), random: () => 0 },
    });
  const signal = new AbortController().signal;

  it("lists models", async () => {
    const ai = on(provider());
    const fake = createFakeTransport([
      { chunks: [JSON.stringify({ data: [{ id: "a" }, { id: "b" }] })] },
    ]);
    const r = await listProviderModels(runtimeWith(ai, fake), ai, "p", signal);
    expect(r).toEqual({
      ok: true,
      models: [expect.objectContaining({ id: "a" }), expect.objectContaining({ id: "b" })],
    });
  });

  it("reports the error kind when the server refuses", async () => {
    const ai = on(provider());
    const fake = createFakeTransport([{ status: 401, chunks: ["{}"] }]);
    expect(await listProviderModels(runtimeWith(ai, fake), ai, "p", signal)).toEqual({
      ok: false,
      kind: "auth",
    });
  });

  it("tests with one small request and needs a model", async () => {
    const ai = on(provider());
    const fake = createFakeTransport([
      {
        chunks: sseText([
          { data: { choices: [{ delta: { content: "OK" } }] } },
          { data: "[DONE]" },
        ]),
      },
    ]);
    const r = await testProvider(runtimeWith(ai, fake), ai, "p", signal);
    expect(r.ok).toBe(true);
    expect(fake.requests).toHaveLength(1);
    const noModel = on(provider({ model: null }));
    expect(
      await testProvider(runtimeWith(noModel, createFakeTransport([])), noModel, "p", signal),
    ).toEqual({ ok: false, kind: "config" });
  });

  it("answers reload-needed before any request", async () => {
    const ai = on(provider());
    const fake = createFakeTransport([]);
    const rt = runtimeWith(ai, fake);
    expect(await listProviderModels(rt, ai, "p", signal, true)).toEqual({
      ok: false,
      kind: "reload",
    });
    expect(await testProvider(rt, ai, "p", signal, true)).toEqual({ ok: false, kind: "reload" });
    expect(fake.requests).toHaveLength(0);
    expect(probeErrorText("reload")).not.toBe("");
  });

  it("is a config error while AI is off (no runtime exists)", async () => {
    expect(await listProviderModels(null, newAiSettings(), "p", signal)).toEqual({
      ok: false,
      kind: "config",
    });
  });
});

describe("buildAgyProvider", () => {
  it("builds one keyless, endpoint-less entry that is usable on the desktop only", () => {
    const ai = newAiSettings();
    const p = buildAgyProvider(ai);
    expect(p).toMatchObject({ kind: "agy-cli", baseUrl: "", preset: "agy" });
    const next = withProvider(withEnabled(ai, true), p!);
    expect(isAiAvailable(next, "desktop", true)).toBe(true);
    expect(isAiAvailable(next, "web")).toBe(false);
    expect(buildAgyProvider(next)).toBeNull();
  });
});

describe("editProvider", () => {
  const base = () => added(newAiSettings(), "custom", "https://llm.example.com/v1");

  it("renames and keeps the key binding when the origin is unchanged", () => {
    const ai = base();
    const id = ai.providers[0]!.id;
    const r = editProvider(
      ai,
      id,
      { name: " Mine ", baseUrl: "https://llm.example.com/v2" },
      "web",
    );
    expect(r).toMatchObject({ ok: true, originChanged: false });
    if (r.ok) expect(r.ai.providers[0]).toMatchObject({ name: "Mine" });
  });

  it("flags a changed origin so the key is cleared", () => {
    const ai = base();
    const r = editProvider(
      ai,
      ai.providers[0]!.id,
      { name: "", baseUrl: "https://other.example.org/v1" },
      "web",
    );
    expect(r).toMatchObject({ ok: true, originChanged: true });
    if (r.ok) expect(r.ai.providers[0]!.baseUrl).toContain("other.example.org");
  });

  it("refuses a bad address and an unknown provider", () => {
    const ai = base();
    const bad = editProvider(ai, ai.providers[0]!.id, { name: "x", baseUrl: "ftp://x" }, "web");
    expect(bad).toMatchObject({ ok: false, reason: "scheme" });
    expect(editProvider(ai, "nope", { name: "x", baseUrl: "https://a.b" }, "web")).toMatchObject({
      ok: false,
      reason: "missing",
    });
  });
});

describe("withTaskPref", () => {
  it("stores a provider and model, and 'default' removes the entry", () => {
    const ai = added(newAiSettings(), "openai", "https://api.openai.com/v1/");
    const id = ai.providers[0]!.id;
    const a = withTaskPref(ai, "organize", id, " gpt-x ");
    expect(a.tasks.organize).toEqual({ provider: id, model: "gpt-x" });
    expect(withTaskPref(a, "organize", "ask", null).tasks.organize).toEqual({
      provider: "ask",
      model: null,
    });
    expect(withTaskPref(a, "organize", "default", null).tasks).toEqual({});
    expect(withTaskPref(a, "organize", "gone", null).tasks).toEqual({});
  });
});

describe("providerNeedsReload", () => {
  const needs = (o: string) => o === "https://new.example.test";
  it("picks the provider whose server origin was not allowed at start", () => {
    expect(providerNeedsReload("https://new.example.test/v1", needs)).toBe(true);
    expect(providerNeedsReload("https://old.example.test/v1", needs)).toBe(false);
    expect(providerNeedsReload("not a url", needs)).toBe(false);
  });
  it("the reload text is plain words, never an internal kind", () => {
    expect(probeErrorText("reload")).not.toMatch(/\(reload\)|reload\)/);
  });
});
