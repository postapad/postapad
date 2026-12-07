import { describe, expect, it } from "vitest";
import { aiParamSpec, normalizeAiSettings, type AiParamKey, type AiSettings } from "@postapad/core";
import {
  applyDrafts,
  cleanModelId,
  draftChanged,
  draftKey,
  groupedSpecs,
  hasOwnValues,
  inheritedParams,
  modelInfoLine,
  modelRows,
  paramHelp,
  paramsToTexts,
  parseField,
  parseTexts,
  placeholderFor,
  wireName,
  type Draft,
} from "./logic";

const spec = (key: AiParamKey) => {
  const s = aiParamSpec(key);
  if (!s) throw new Error(key);
  return s;
};

const settings = (profiles: unknown[] = []): AiSettings =>
  normalizeAiSettings({
    enabled: true,
    providers: [
      {
        id: "local",
        name: "Local",
        kind: "ollama",
        preset: "ollama",
        baseUrl: "http://localhost:11434",
        model: "qwen:latest",
      },
      {
        id: "claude",
        name: "Claude",
        kind: "anthropic",
        preset: "anthropic",
        baseUrl: "https://api.anthropic.com",
        model: null,
      },
    ],
    profiles,
  });

const drafts = (...ds: Draft[]): Map<string, Draft> =>
  new Map(ds.map((d) => [draftKey(d.provider, d.model), d]));

describe("parseField", () => {
  it("treats an empty field as not set", () => {
    expect(parseField(spec("temperature"), "ollama", "  ")).toEqual({ ok: true, value: undefined });
  });

  it("takes numbers in range, with a comma as decimal point too", () => {
    expect(parseField(spec("temperature"), "ollama", "0.3")).toEqual({ ok: true, value: 0.3 });
    expect(parseField(spec("temperature"), "ollama", "0,7")).toEqual({ ok: true, value: 0.7 });
    expect(parseField(spec("temperature"), "ollama", ".5")).toEqual({ ok: true, value: 0.5 });
  });

  it("refuses out-of-range, malformed and partial numbers with a message naming the range", () => {
    for (const bad of ["3", "-1", "abc", "1e2", "0.3x"]) {
      const r = parseField(spec("temperature"), "ollama", bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("0");
    }
  });

  it("uses the range of the provider kind", () => {
    expect(parseField(spec("temperature"), "ollama", "1.5").ok).toBe(true);
    expect(parseField(spec("temperature"), "anthropic", "1.5").ok).toBe(false);
  });

  it("needs whole numbers for integer fields", () => {
    expect(parseField(spec("contextLength"), "ollama", "8192")).toEqual({ ok: true, value: 8192 });
    expect(parseField(spec("contextLength"), "ollama", "8192.5").ok).toBe(false);
    expect(parseField(spec("contextLength"), "ollama", "100").ok).toBe(false);
  });

  it("reads stop sequences one per line, skipping empty lines", () => {
    expect(parseField(spec("stop"), "ollama", "END\n\n###\r\n")).toEqual({
      ok: true,
      value: ["END", "###"],
    });
    const five = "a\nb\nc\nd\ne";
    expect(parseField(spec("stop"), "openai-compatible", five).ok).toBe(false);
  });

  it("checks durations and switches", () => {
    expect(parseField(spec("keepAlive"), "ollama", "30m")).toEqual({ ok: true, value: "30m" });
    expect(parseField(spec("keepAlive"), "ollama", "soon").ok).toBe(false);
    expect(parseField(spec("useMmap"), "ollama", "false")).toEqual({ ok: true, value: false });
  });
});

describe("texts and drafts", () => {
  it("round-trips stored values through field texts", () => {
    const texts = paramsToTexts({
      temperature: 0.4,
      stop: ["A", "B"],
      useMmap: true,
      keepAlive: "5m",
    });
    expect(texts).toEqual({ temperature: "0.4", stop: "A\nB", useMmap: "true", keepAlive: "5m" });
    expect(parseTexts("ollama", texts)).toEqual({
      params: { temperature: 0.4, stop: ["A", "B"], useMmap: true, keepAlive: "5m" },
      errors: {},
    });
  });

  it("ignores fields the provider kind does not have", () => {
    expect(parseTexts("anthropic", { numGpu: "10", temperature: "0.5" }).params).toEqual({
      temperature: 0.5,
    });
  });

  it("sees a draft typed then cleared as unchanged", () => {
    const ai = settings([
      { provider: "local", model: "qwen:latest", params: { temperature: 0.2 } },
    ]);
    const d: Draft = {
      provider: "local",
      model: "qwen:latest",
      texts: { temperature: "0.2", topK: "" },
    };
    expect(draftChanged(ai, d)).toBe(false);
    expect(draftChanged(ai, { ...d, texts: { temperature: "0.3" } })).toBe(true);
  });

  it("saves changed drafts and drops a profile that became empty", () => {
    const ai = settings([{ provider: "local", model: "old:1b", params: { seed: 1 } }]);
    const r = applyDrafts(ai, [
      {
        provider: "local",
        model: "qwen:latest",
        texts: { temperature: "0.3", contextLength: "8192" },
      },
      { provider: "local", model: "old:1b", texts: { seed: "" } },
      { provider: "local", model: null, texts: { keepAlive: "30m" } },
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.ai.profiles).toEqual(
      expect.arrayContaining([
        {
          provider: "local",
          model: "qwen:latest",
          params: { temperature: 0.3, contextLength: 8192 },
        },
        { provider: "local", model: null, params: { keepAlive: "30m" } },
      ]),
    );
    expect(r.ai.profiles.some((p) => p.model === "old:1b")).toBe(false);
  });

  it("refuses to save and names every invalid field", () => {
    const ai = settings();
    const r = applyDrafts(ai, [
      { provider: "local", model: "qwen:latest", texts: { temperature: "9", topK: "5" } },
      { provider: "claude", model: null, texts: { maxOutputTokens: "lots" } },
    ]);
    expect(r).toEqual({
      ok: false,
      invalid: [
        { provider: "local", model: "qwen:latest", key: "temperature" },
        { provider: "claude", model: null, key: "maxOutputTokens" },
      ],
    });
  });

  it("knows which models have values of their own, preferring the draft", () => {
    const ai = settings([{ provider: "local", model: "qwen:latest", params: { seed: 3 } }]);
    expect(hasOwnValues(ai, drafts(), "local", "qwen:latest")).toBe(true);
    expect(hasOwnValues(ai, drafts(), "local", "other")).toBe(false);
    const cleared = drafts({ provider: "local", model: "qwen:latest", texts: { seed: " " } });
    expect(hasOwnValues(ai, cleared, "local", "qwen:latest")).toBe(false);
  });

  it("inherits the all-models draft (valid fields only), else what is stored", () => {
    const ai = settings([{ provider: "local", model: null, params: { temperature: 0.9 } }]);
    const local = { id: "local", kind: "ollama" as const };
    expect(inheritedParams(ai, drafts(), local)).toEqual({ temperature: 0.9 });
    const d = drafts({ provider: "local", model: null, texts: { topK: "20", temperature: "7" } });
    expect(inheritedParams(ai, d, local)).toEqual({ topK: 20 });
  });
});

describe("model list", () => {
  it("lists server models, then the chosen one, stored ones, drafts and typed ids, once each", () => {
    const ai = settings([{ provider: "local", model: "stored:7b", params: { seed: 1 } }]);
    const rows = modelRows(
      ai,
      drafts({ provider: "local", model: "draft:3b", texts: { seed: "2" } }),
      "local",
      [
        { id: "a:1b", name: "a:1b" },
        { id: "b:2b", name: "Model B" },
      ],
      ["typed:9b", "a:1b"],
    );
    expect(rows).toEqual([
      { id: "a:1b", name: null, own: false },
      { id: "b:2b", name: "Model B", own: false },
      { id: "qwen:latest", name: null, own: false },
      { id: "stored:7b", name: null, own: true },
      { id: "draft:3b", name: null, own: true },
      { id: "typed:9b", name: null, own: false },
    ]);
  });

  it("cleans typed model ids", () => {
    expect(cleanModelId("  llama3:8b ")).toBe("llama3:8b");
    expect(cleanModelId("   ")).toBeNull();
    expect(cleanModelId("a\u0007b")).toBeNull();
    expect(cleanModelId("x".repeat(201))).toBeNull();
  });
});

describe("what the fields show", () => {
  it("prefers the all-models value, then the model default, then plain Default", () => {
    const details = {
      id: "qwen:latest",
      contextLength: 32768,
      maxOutputTokens: null,
      defaults: { temperature: 0.7, topK: 20 },
      thinkValues: ["low", "high"],
      thinkDefault: "high",
      capabilities: ["tools", "thinking"],
    };
    expect(placeholderFor("temperature", { temperature: 0.2 }, details)).toBe("0.2 (all models)");
    expect(placeholderFor("temperature", {}, details)).toBe("0.7");
    expect(placeholderFor("keepAlive", { keepAlive: "30m" }, null)).toBe("30m (all models)");
    expect(placeholderFor("think", {}, details)).toBe("High");
    expect(placeholderFor("seed", {}, details)).toBe("Default");
    expect(placeholderFor("stop", { stop: ["A", "B"] }, null)).toBe("A · B (all models)");
    expect(modelInfoLine(details, undefined)).toBe(
      "Context up to 32,768 tokens · can use tools · can think",
    );
    expect(modelInfoLine(null, undefined)).toBe("");
  });

  it("groups parameters per provider kind", () => {
    const anthropic = groupedSpecs("anthropic");
    expect(anthropic.common.map((s) => s.key)).not.toContain("temperature");
    expect(anthropic.advanced.map((s) => s.key)).toContain("temperature");
    expect(groupedSpecs("ollama").common.map((s) => s.key)).toContain("contextLength");
    expect(groupedSpecs("ollama").advanced.map((s) => s.key)).toContain("numGpu");
  });

  it("names parameters as each API spells them", () => {
    expect(wireName("contextLength", "ollama")).toBe("num_ctx");
    expect(wireName("contextLength", "anthropic")).toBe("");
    expect(wireName("stop", "anthropic")).toBe("stop_sequences");
    expect(wireName("effort", "openai-compatible")).toBe("reasoning_effort");
  });

  it("warns that newer Claude models refuse sampling settings", () => {
    expect(paramHelp("temperature", "anthropic")).not.toBe(paramHelp("temperature", "ollama"));
    expect(paramHelp("temperature", "anthropic").length).toBeGreaterThan(
      paramHelp("temperature", "ollama").length,
    );
  });
});
