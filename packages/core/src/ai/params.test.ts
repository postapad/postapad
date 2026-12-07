import { describe, expect, it } from "vitest";
import { normalizeAiSettings } from "./config";
import {
  AI_PARAM_SPECS,
  aiParamGroup,
  aiParamRange,
  aiParamSpec,
  aiParamsForKind,
  applyModelParams,
  modelParamsFor,
  normalizeModelParams,
  normalizeProfiles,
  storedModelParams,
  withModelParams,
} from "./params";
import type { AiChatRequest, AiSettings } from "./types";

const providers = [
  { id: "spark", kind: "ollama" as const },
  { id: "claude", kind: "anthropic" as const },
  { id: "oai", kind: "openai-compatible" as const },
];

const baseReq: AiChatRequest = {
  model: "m",
  system: null,
  messages: [{ role: "user", content: "hi" }],
  maxTokens: 4096,
  effort: null,
  stopSequences: ["END"],
};

describe("parameter catalog", () => {
  it("has unique keys and a range for every number parameter", () => {
    const keys = AI_PARAM_SPECS.map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const s of AI_PARAM_SPECS) {
      if (s.type === "float" || s.type === "int") {
        expect(s.min, s.key).toBeTypeOf("number");
        expect(s.max, s.key).toBeTypeOf("number");
      }
      expect(Object.keys(s.kinds).length, s.key).toBeGreaterThan(0);
    }
  });

  it("offers each kind only its own parameters", () => {
    const ollama = aiParamsForKind("ollama").map((s) => s.key);
    expect(ollama).toEqual(
      expect.arrayContaining(["temperature", "contextLength", "keepAlive", "think", "numGpu"]),
    );
    expect(ollama).not.toContain("effort");
    const claude = aiParamsForKind("anthropic").map((s) => s.key);
    expect(claude).toEqual(
      expect.arrayContaining(["temperature", "topP", "topK", "maxOutputTokens", "effort"]),
    );
    expect(claude).not.toContain("seed");
    expect(claude).not.toContain("keepAlive");
    const oai = aiParamsForKind("openai-compatible").map((s) => s.key);
    expect(oai).toEqual(
      expect.arrayContaining(["seed", "presencePenalty", "frequencyPenalty", "effort"]),
    );
    expect(oai).not.toContain("numCtx");
    expect(aiParamsForKind("agy-cli")).toEqual([]);
  });

  it("uses kind-specific ranges and groups", () => {
    const temp = aiParamSpec("temperature")!;
    expect(aiParamRange(temp, "anthropic")).toEqual({ min: 0, max: 1 });
    expect(aiParamRange(temp, "ollama")).toEqual({ min: 0, max: 2 });
    expect(aiParamGroup(temp, "ollama")).toBe("common");
    expect(aiParamGroup(temp, "anthropic")).toBe("advanced");
    expect(aiParamGroup(aiParamSpec("minP")!, "ollama")).toBe("advanced");
  });
});

describe("normalizeModelParams", () => {
  it("keeps valid values and drops invalid, out-of-range and foreign ones", () => {
    expect(
      normalizeModelParams(
        {
          temperature: 0.7,
          topP: 1.5,
          topK: 2.5,
          contextLength: 32768,
          seed: -3,
          effort: "high",
          keepAlive: "10m",
          think: "high",
          useMmap: "yes",
          numGpu: 0,
          unknown: 1,
        },
        "ollama",
      ),
    ).toEqual({
      temperature: 0.7,
      contextLength: 32768,
      keepAlive: "10m",
      think: "high",
      numGpu: 0,
    });
  });

  it("checks the per-kind bounds and choices", () => {
    expect(normalizeModelParams({ temperature: 1.5 }, "anthropic")).toEqual({});
    expect(normalizeModelParams({ temperature: 1.5 }, "openai-compatible")).toEqual({
      temperature: 1.5,
    });
    expect(normalizeModelParams({ effort: "max" }, "anthropic")).toEqual({ effort: "max" });
    expect(normalizeModelParams({ effort: "max" }, "openai-compatible")).toEqual({});
    expect(normalizeModelParams({ effort: "minimal" }, "openai-compatible")).toEqual({
      effort: "minimal",
    });
  });

  it("validates stop lists and durations", () => {
    expect(normalizeModelParams({ stop: ["a", "", "a", "b"] }, "ollama")).toEqual({
      stop: ["a", "b"],
    });
    expect(normalizeModelParams({ stop: ["1", "2", "3", "4", "5"] }, "openai-compatible")).toEqual(
      {},
    );
    expect(normalizeModelParams({ stop: [] }, "ollama")).toEqual({});
    for (const ok of ["-1", "0", "300", "5m", "1h30m", "1.5h", "90s"])
      expect(normalizeModelParams({ keepAlive: ok }, "ollama"), ok).toEqual({ keepAlive: ok });
    for (const bad of ["", "5 m", "forever", "-5m", "1d"])
      expect(normalizeModelParams({ keepAlive: bad }, "ollama"), bad).toEqual({});
    expect(normalizeModelParams({ think: "High!" }, "ollama")).toEqual({});
  });

  it("returns {} for anything that is not an object", () => {
    expect(normalizeModelParams(null, "ollama")).toEqual({});
    expect(normalizeModelParams([1], "ollama")).toEqual({});
  });
});

describe("profiles", () => {
  it("normalizes: known provider, cleaned params, no empty or duplicate profiles", () => {
    const out = normalizeProfiles(
      [
        { provider: "spark", model: "qwen4:latest", params: { contextLength: 65536, x: 1 } },
        { provider: "spark", model: "qwen4:latest", params: { temperature: 0.1 } },
        { provider: "spark", model: null, params: { keepAlive: "30m" } },
        { provider: "gone", model: "m", params: { temperature: 0.1 } },
        { provider: "claude", model: "c", params: { keepAlive: "5m" } },
        { provider: "claude", model: "  ", params: { temperature: 0.1 } },
        { provider: "claude", model: "a\u0007b", params: { temperature: 0.1 } },
        { provider: "claude", model: 5, params: { temperature: 0.1 } },
        "junk",
      ],
      providers,
      200,
    );
    expect(out).toEqual([
      { provider: "spark", model: "qwen4:latest", params: { contextLength: 65536 } },
      { provider: "spark", model: null, params: { keepAlive: "30m" } },
    ]);
  });

  it("is part of the settings normalization", () => {
    const ai = normalizeAiSettings({
      providers: [{ id: "spark", kind: "ollama", baseUrl: "http://spark:11434" }],
      profiles: [{ provider: "spark", model: "m", params: { numCtx: 1, contextLength: 8192 } }],
    });
    expect(ai.profiles).toEqual([
      { provider: "spark", model: "m", params: { contextLength: 8192 } },
    ]);
  });

  const ai = (): Pick<AiSettings, "profiles" | "providers"> =>
    normalizeAiSettings({
      providers: [
        { id: "spark", kind: "ollama", baseUrl: "http://spark:11434" },
        { id: "claude", kind: "anthropic", baseUrl: "https://api.anthropic.com" },
      ],
      profiles: [
        { provider: "spark", model: null, params: { temperature: 0.5, keepAlive: "30m" } },
        {
          provider: "spark",
          model: "qwen4:latest",
          params: { temperature: 0.2, contextLength: 32768 },
        },
      ],
    });

  it("merges the provider-wide fallback under the model's own values", () => {
    expect(modelParamsFor(ai(), "spark", "qwen4:latest")).toEqual({
      temperature: 0.2,
      keepAlive: "30m",
      contextLength: 32768,
    });
    expect(modelParamsFor(ai(), "spark", "other")).toEqual({ temperature: 0.5, keepAlive: "30m" });
    expect(modelParamsFor(ai(), "claude", "x")).toEqual({});
    expect(storedModelParams(ai(), "spark", null)).toEqual({ temperature: 0.5, keepAlive: "30m" });
  });

  it("withModelParams replaces in place, adds, removes when empty and ignores unknown providers", () => {
    const a = ai();
    const replaced = withModelParams(a, "spark", "qwen4:latest", { topK: 20, bogus: 1 });
    expect(replaced.profiles[1]).toEqual({
      provider: "spark",
      model: "qwen4:latest",
      params: { topK: 20 },
    });
    expect(a.profiles[1]!.params).toEqual({ temperature: 0.2, contextLength: 32768 }); // not mutated
    const added = withModelParams(a, "claude", "claude-x", { effort: "high", keepAlive: "5m" });
    expect(added.profiles.at(-1)).toEqual({
      provider: "claude",
      model: "claude-x",
      params: { effort: "high" },
    });
    expect(withModelParams(a, "spark", null, {}).profiles).toHaveLength(1);
    expect(withModelParams(a, "nope", "m", { temperature: 1 })).toBe(a);
  });
});

describe("applyModelParams", () => {
  it("leaves the request alone for an empty profile", () => {
    expect(applyModelParams(baseReq, {})).toBe(baseReq);
  });

  it("folds output limit, stop and effort in and carries the profile", () => {
    const req = applyModelParams(baseReq, {
      maxOutputTokens: 1000,
      stop: ["END", "###"],
      effort: "low",
      temperature: 0.3,
    });
    expect(req.maxTokens).toBe(1000);
    expect(req.stopSequences).toEqual(["END", "###"]);
    expect(req.effort).toBe("low");
    expect(req.params).toEqual({
      maxOutputTokens: 1000,
      stop: ["END", "###"],
      effort: "low",
      temperature: 0.3,
    });
    expect(baseReq.stopSequences).toEqual(["END"]);
  });
});
