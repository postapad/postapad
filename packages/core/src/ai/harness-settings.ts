// Per-model harness settings: stored on `AiModelProfile.harness`, normalized, and resolved for one request. A field
// the model's profile does not set falls back to the provider-wide profile (`model: null`), then to the default.
// Kept apart from the prompt texts (`harness-profile.ts`) so `params.ts` can use it without an import cycle. Pure.
import { HARNESS_BUDGET_LIMITS } from "./harness/budgets";
import {
  AI_HARNESS_BUDGET_KEYS,
  AI_HARNESS_INSTRUCTION_CHARS,
  type AiHarnessBudgetKey,
  type AiHarnessSettings,
  type AiHarnessStyle,
  type AiHarnessTools,
  type AiProviderConfig,
  type AiSettings,
} from "./types";

export type ResolvedHarnessStyle = "full" | "compact";

/** The harness a request to one model uses, every field resolved. */
export interface ResolvedHarness {
  /** What was set (`auto` when nothing says otherwise). */
  styleSetting: AiHarnessStyle;
  /** The style in effect: `auto` resolved. */
  style: ResolvedHarnessStyle;
  instructions: string;
  tools: AiHarnessTools;
  budgets: Partial<Record<AiHarnessBudgetKey, number>>;
}

/** `auto` is `compact` for local servers whose context is unknown or at most this many tokens. */
export const COMPACT_CONTEXT_TOKENS = 32_000;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Stored harness settings made valid: unknown style or tools value -> `auto`, text cut, budgets clamped. */
export function normalizeHarnessSettings(raw: unknown): AiHarnessSettings {
  const out: AiHarnessSettings = {};
  if (!isObj(raw)) return out;
  if (raw.style !== undefined)
    out.style = raw.style === "full" || raw.style === "compact" ? raw.style : "auto";
  if (typeof raw.instructions === "string") {
    const text = raw.instructions.replace(/\r\n?/g, "\n").slice(0, AI_HARNESS_INSTRUCTION_CHARS);
    if (text.trim() !== "") out.instructions = text;
  }
  if (raw.tools !== undefined) out.tools = raw.tools === "off" ? "off" : "auto";
  if (isObj(raw.budgets)) {
    const budgets: Partial<Record<AiHarnessBudgetKey, number>> = {};
    for (const k of AI_HARNESS_BUDGET_KEYS) {
      const v = raw.budgets[k];
      if (typeof v !== "number" || !Number.isFinite(v)) continue;
      const { min, max } = HARNESS_BUDGET_LIMITS[k];
      budgets[k] = Math.min(max, Math.max(min, Math.floor(v)));
    }
    if (Object.keys(budgets).length > 0) out.budgets = budgets;
  }
  return out;
}

export const isEmptyHarness = (h: AiHarnessSettings | undefined): boolean =>
  h === undefined || Object.keys(h).length === 0;

const storedHarness = (
  ai: Pick<AiSettings, "profiles">,
  providerId: string,
  model: string | null,
): AiHarnessSettings =>
  ai.profiles.find((p) => p.provider === providerId && p.model === model)?.harness ?? {};

/** The harness settings stored for exactly this provider + model (`null` = the provider-wide fallback). */
export function storedModelHarness(
  ai: Pick<AiSettings, "profiles">,
  providerId: string,
  model: string | null,
): AiHarnessSettings {
  const h = storedHarness(ai, providerId, model);
  return { ...h, ...(h.budgets ? { budgets: { ...h.budgets } } : {}) };
}

/**
 * The harness for a request to `model`: each field comes from the model's profile, else the provider-wide profile,
 * else the default. `contextTokens` is the model's context length when known (null = unknown); it only matters for
 * `style: auto`, which is `compact` for a local server (not Claude) whose context is unknown or small.
 */
export function resolveHarnessProfile(
  ai: Pick<AiSettings, "profiles">,
  provider: Pick<AiProviderConfig, "id" | "kind">,
  model: string,
  contextTokens: number | null = null,
): ResolvedHarness {
  const own = storedHarness(ai, provider.id, model);
  const wide = storedHarness(ai, provider.id, null);
  const styleSetting = own.style ?? wide.style ?? "auto";
  const local = provider.kind === "openai-compatible" || provider.kind === "ollama";
  const style: ResolvedHarnessStyle =
    styleSetting === "auto"
      ? local && (contextTokens === null || contextTokens <= COMPACT_CONTEXT_TOKENS)
        ? "compact"
        : "full"
      : styleSetting;
  return {
    styleSetting,
    style,
    instructions: own.instructions ?? wide.instructions ?? "",
    tools: own.tools ?? wide.tools ?? "auto",
    budgets: { ...wide.budgets, ...own.budgets },
  };
}

/**
 * Settings with the harness of provider + model replaced by `harness` (normalized); an empty harness removes it,
 * and a profile left with neither parameters nor harness is removed. Unknown provider: settings unchanged.
 */
export function withModelHarness<T extends Pick<AiSettings, "profiles" | "providers">>(
  ai: T,
  providerId: string,
  model: string | null,
  harness: unknown,
): T {
  if (!ai.providers.some((p) => p.id === providerId)) return ai;
  const clean = normalizeHarnessSettings(harness);
  const idx = ai.profiles.findIndex((p) => p.provider === providerId && p.model === model);
  const old = idx < 0 ? undefined : ai.profiles[idx];
  const params = old?.params ?? {};
  const rest = ai.profiles.filter((_, i) => i !== idx);
  if (isEmptyHarness(clean) && Object.keys(params).length === 0) return { ...ai, profiles: rest };
  const next = {
    provider: providerId,
    model,
    params,
    ...(isEmptyHarness(clean) ? {} : { harness: clean }),
  };
  const profiles = [...rest];
  profiles.splice(idx < 0 ? profiles.length : idx, 0, next);
  return { ...ai, profiles };
}
