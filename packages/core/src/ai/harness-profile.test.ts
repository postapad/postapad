import { describe, expect, it } from "vitest";
import { normalizeAiSettings } from "./config";
import {
  composeSkillSystem,
  composeSystem,
  chatSystemPrompt,
  skillFormat,
  type SkillFormatId,
} from "./harness-profile";
import {
  normalizeHarnessSettings,
  resolveHarnessProfile,
  withModelHarness,
} from "./harness-settings";
import { harnessAllowed, harnessSystemPrompt, harnessToolsFor } from "./harness/loop";
import { harnessBudgets } from "./harness/budgets";
import { withModelParams } from "./params";
import type { AiProviderConfig, AiSettings } from "./types";

const provider = (id: string, kind: AiProviderConfig["kind"]): AiProviderConfig => ({
  id,
  kind,
  name: id,
  preset: null,
  baseUrl: "https://x.test",
  model: "m",
  rememberKey: false,
});

const ai = (profiles: AiSettings["profiles"] = []): AiSettings => ({
  ...normalizeAiSettings({}),
  providers: [provider("spark", "ollama"), provider("claude", "anthropic")],
  profiles,
});

describe("harness settings", () => {
  it("normalizes: unknown style/tools -> auto, text cut to 4000, budgets clamped", () => {
    const h = normalizeHarnessSettings({
      style: "weird",
      tools: "maybe",
      instructions: "x".repeat(5000),
      budgets: { maxTurns: 1000, maxToolCalls: 5.7, bogus: 3, maxReadChars: "no" },
    });
    expect(h.style).toBe("auto");
    expect(h.tools).toBe("auto");
    expect(h.instructions).toHaveLength(4000);
    expect(h.budgets).toEqual({ maxTurns: 20, maxToolCalls: 5 });
    expect(normalizeHarnessSettings({ instructions: "   " })).toEqual({});
  });

  it("survives a settings round trip (export/import)", () => {
    const profiles = [
      {
        provider: "spark",
        model: "q",
        params: {},
        harness: { style: "compact" as const, instructions: "Be brief." },
      },
    ];
    const again = normalizeAiSettings(
      JSON.parse(JSON.stringify({ ...ai(profiles), enabled: true })),
    );
    expect(again.profiles[0]?.harness).toEqual({ style: "compact", instructions: "Be brief." });
  });

  it("falls back per field: model -> provider-wide -> default", () => {
    const a = ai([
      {
        provider: "spark",
        model: null,
        params: {},
        harness: { instructions: "wide", tools: "off", budgets: { maxTurns: 3 } },
      },
      {
        provider: "spark",
        model: "q",
        params: {},
        harness: { style: "full", budgets: { maxToolCalls: 2 } },
      },
    ]);
    const r = resolveHarnessProfile(a, provider("spark", "ollama"), "q");
    expect(r).toMatchObject({ style: "full", instructions: "wide", tools: "off" });
    expect(r.budgets).toEqual({ maxTurns: 3, maxToolCalls: 2 });
    const other = resolveHarnessProfile(a, provider("spark", "ollama"), "z");
    expect(other.style).toBe("compact"); // auto, local, unknown context
    const reset = withModelHarness(a, "spark", "q", { instructions: "mine" });
    const r2 = resolveHarnessProfile(reset, provider("spark", "ollama"), "q");
    expect(r2.instructions).toBe("mine");
    expect(r2.tools).toBe("off");
  });

  it("auto: compact for local models with unknown or small context, full for Claude or big contexts", () => {
    const spark = provider("spark", "ollama");
    expect(resolveHarnessProfile(ai(), spark, "q", 8_000).style).toBe("compact");
    expect(resolveHarnessProfile(ai(), spark, "q", 128_000).style).toBe("full");
    expect(resolveHarnessProfile(ai(), provider("claude", "anthropic"), "c", null).style).toBe(
      "full",
    );
  });

  it("keeps params when the harness is cleared and the harness when params are cleared", () => {
    let a = withModelParams(ai(), "spark", "q", { temperature: 0.2 });
    a = withModelHarness(a, "spark", "q", { style: "compact" });
    expect(a.profiles[0]).toMatchObject({
      params: { temperature: 0.2 },
      harness: { style: "compact" },
    });
    const noParams = withModelParams(a, "spark", "q", {});
    expect(noParams.profiles[0]?.harness).toEqual({ style: "compact" });
    const gone = withModelHarness(noParams, "spark", "q", {});
    expect(gone.profiles).toEqual([]);
  });

  it("tools off makes harnessAllowed false", () => {
    const p = { config: provider("spark", "ollama") };
    const on = { enabled: true, explore: true };
    expect(harnessAllowed(on, { explore: true }, p)).toBe(true);
    expect(harnessAllowed(on, { explore: true }, p, { tools: "off" })).toBe(false);
  });
});

describe("prompt styles", () => {
  const ids: SkillFormatId[] = ["organize", "restyle", "find-links", "beamer-assist", "title"];

  it("compact formats are shorter than full ones", () => {
    for (const id of ids)
      expect(skillFormat(id, "compact").length, id).toBeLessThan(skillFormat(id, "full").length);
    expect(chatSystemPrompt("compact").length).toBeLessThan(chatSystemPrompt("full").length);
  });

  it("two models differ only in the rules and model layers", () => {
    const prompt = "Reply in {language}. Suggest a title.";
    const full = composeSkillSystem(prompt, "Korean", "title", { style: "full", instructions: "" });
    const small = composeSkillSystem(prompt, "Korean", "title", {
      style: "compact",
      instructions: "Be terse.",
    });
    const task = "Reply in Korean. Suggest a title.";
    expect(full.system.startsWith(task)).toBe(true);
    expect(small.system.startsWith(task)).toBe(true);
    expect(full.layers).toMatchObject({ task: task.length, model: 0, style: "full" });
    expect(small.layers.model).toBeGreaterThan(0);
    expect(small.system.endsWith("Be terse.")).toBe(true);
    expect(small.base).not.toContain("Be terse.");
  });

  it("composeSystem leaves out empty layers", () => {
    expect(composeSystem("task", "", "", "full").system).toBe("task");
  });

  it("compact harness rules show the cite example and only search and read tools", () => {
    const b = harnessBudgets({ kind: "ollama", inputChars: 24_000 });
    const compact = harnessSystemPrompt(b, "compact");
    expect(compact).toContain('[cite:NOTE_ID "');
    expect(compact).not.toContain("outline");
    expect(compact.length).toBeLessThan(harnessSystemPrompt(b, "full").length);
    expect(harnessToolsFor("compact").map((t) => t.name)).toEqual(["search_notes", "read_note"]);
    expect(harnessToolsFor("full")).toHaveLength(5);
  });
});
