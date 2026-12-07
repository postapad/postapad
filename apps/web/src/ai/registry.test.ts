import { describe, expect, it, vi } from "vitest";
import {
  newAiSettings,
  type AiProvider,
  type AiProviderConfig,
  type AiProviderDeps,
  type AiSettings,
} from "@postapad/core";
import { createProviderRegistry } from "./registry";

const deps = {} as AiProviderDeps;
const cfg = (id: string, over: Partial<AiProviderConfig> = {}): AiProviderConfig => ({
  id,
  name: id,
  kind: "openai-compatible",
  preset: null,
  baseUrl: "https://api.example.com/v1",
  model: "m",
  rememberKey: false,
  ...over,
});
const settings = (enabled: boolean, providers: AiProviderConfig[]): AiSettings => ({
  ...newAiSettings(),
  enabled,
  providers,
});
const fake = (c: AiProviderConfig): AiProvider => ({
  config: c,
  listModels: async () => [],
  chat: async () => ({ model: "m", text: "", thinking: "", stop: "end", usage: null }),
});

describe("provider registry", () => {
  it("constructs nothing while AI is off", () => {
    const factory = vi.fn(fake);
    const r = createProviderRegistry(deps);
    r.registerKind("openai-compatible", factory);
    expect(() => r.get(settings(false, [cfg("a")]), "a")).toThrow(
      expect.objectContaining({ kind: "config" }),
    );
    expect(factory).not.toHaveBeenCalled();
    expect(r.size()).toBe(0);
  });

  it("builds lazily by kind, caches, and rebuilds on a config change", () => {
    const factory = vi.fn(fake);
    const r = createProviderRegistry(deps);
    r.registerKind("openai-compatible", factory);
    const ai = settings(true, [cfg("a")]);
    expect(r.get(ai, "a")).toBe(r.get(ai, "a"));
    expect(factory).toHaveBeenCalledTimes(1);
    r.get(settings(true, [cfg("a", { model: "other" })]), "a");
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it("reports unsupported kinds and unknown providers", () => {
    const r = createProviderRegistry(deps);
    expect(() => r.get(settings(true, [cfg("a")]), "a")).toThrow(
      expect.objectContaining({ kind: "unsupported" }),
    );
    expect(() => r.get(settings(true, [cfg("a")]), "zzz")).toThrow(
      expect.objectContaining({ kind: "config" }),
    );
  });

  it("prunes removed providers and everything when the gate closes", () => {
    const r = createProviderRegistry(deps);
    r.registerKind("openai-compatible", fake);
    r.get(settings(true, [cfg("a"), cfg("b")]), "a");
    r.get(settings(true, [cfg("a"), cfg("b")]), "b");
    r.prune(settings(true, [cfg("a")]));
    expect(r.size()).toBe(1);
    r.prune(settings(false, [cfg("a")]));
    expect(r.size()).toBe(0);
  });
});
