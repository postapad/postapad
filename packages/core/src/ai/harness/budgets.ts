// Harness budgets: per-adapter defaults, scaled to the provider's input limit, and clamped user overrides.
import { CHARS_PER_TOKEN } from "../context";
import type { AiProviderKind } from "../types";
import type { HarnessBudgets } from "./types";

export const HARNESS_BUDGET_LIMITS: Readonly<
  Record<keyof HarnessBudgets, { min: number; max: number }>
> = {
  maxTurns: { min: 2, max: 20 },
  maxToolCalls: { min: 1, max: 100 },
  maxCallsPerTurn: { min: 1, max: 10 },
  maxReadChars: { min: 2_000, max: 4_000_000 },
  maxCharsPerRead: { min: 500, max: 1_000_000 },
  maxOutputTokens: { min: 256, max: 1_000_000 },
  maxTotalTokens: { min: 4_000, max: 20_000_000 },
};

/**
 * Defaults per adapter. Claude follows tool instructions well and has a large context; OpenAI-compatible servers
 * and Ollama servers are often small local models with short contexts and weaker tool use, so they get fewer turns
 * and less text.
 */
export const HARNESS_DEFAULT_BUDGETS: Readonly<
  Record<Exclude<AiProviderKind, "agy-cli">, Readonly<HarnessBudgets>>
> = {
  anthropic: {
    maxTurns: 8,
    maxToolCalls: 24,
    maxCallsPerTurn: 6,
    maxReadChars: 60_000,
    maxCharsPerRead: 12_000,
    maxOutputTokens: null,
    maxTotalTokens: 400_000,
  },
  "openai-compatible": {
    maxTurns: 6,
    maxToolCalls: 12,
    maxCallsPerTurn: 4,
    maxReadChars: 24_000,
    maxCharsPerRead: 6_000,
    maxOutputTokens: null,
    maxTotalTokens: 120_000,
  },
  ollama: {
    maxTurns: 6,
    maxToolCalls: 12,
    maxCallsPerTurn: 4,
    maxReadChars: 24_000,
    maxCharsPerRead: 6_000,
    maxOutputTokens: null,
    maxTotalTokens: 120_000,
  },
};

/** Provider kinds that can run the harness (the `agy` CLI has no tool calls). */
export const harnessSupportsKind = (kind: AiProviderKind): boolean => kind !== "agy-cli";

const clamp = (k: keyof HarnessBudgets, v: number): number => {
  const { min, max } = HARNESS_BUDGET_LIMITS[k];
  return Math.min(max, Math.max(min, Math.floor(v)));
};

/**
 * Budgets for a provider: the adapter default with reading sized to `inputChars`, the room one request has for
 * text (from the model's context). Most of it goes to reading notes, the rest is left for the prompt and the
 * conversation. Claude is billed per token, so its reading stays at the default ceiling; local servers read as much
 * as their context holds. Then `overrides` (invalid values ignored) and the limits apply.
 */
export function harnessBudgets(
  config: { kind: AiProviderKind; inputChars: number },
  overrides: Partial<Record<keyof HarnessBudgets, unknown>> = {},
): HarnessBudgets {
  const base =
    config.kind === "agy-cli"
      ? HARNESS_DEFAULT_BUDGETS["openai-compatible"]
      : HARNESS_DEFAULT_BUDGETS[config.kind];
  const read = Math.floor(config.inputChars * 0.6);
  const metered = config.kind === "anthropic";
  const maxReadChars = metered ? Math.min(base.maxReadChars, read) : read;
  const out: HarnessBudgets = {
    ...base,
    maxReadChars,
    maxCharsPerRead: metered
      ? Math.min(base.maxCharsPerRead, maxReadChars)
      : Math.max(base.maxCharsPerRead, Math.floor(maxReadChars / 4)),
    maxTotalTokens: metered
      ? base.maxTotalTokens
      : Math.max(base.maxTotalTokens, Math.ceil(maxReadChars / CHARS_PER_TOKEN) * base.maxTurns),
  };
  for (const k of Object.keys(HARNESS_BUDGET_LIMITS) as (keyof HarnessBudgets)[]) {
    const v = overrides[k];
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    const cur = out[k];
    if (cur !== null) out[k] = clamp(k, cur);
  }
  out.maxCallsPerTurn = Math.min(out.maxCallsPerTurn, out.maxToolCalls);
  out.maxCharsPerRead = Math.min(out.maxCharsPerRead, out.maxReadChars);
  return out;
}
