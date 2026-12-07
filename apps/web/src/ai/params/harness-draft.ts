// The "Instructions" section of the model settings: the harness fields of one model as the texts on screen, and how
// they become stored settings. Empty text = the field is not set (it falls back to "All models", then the default).
import {
  AI_HARNESS_INSTRUCTION_CHARS,
  normalizeHarnessSettings,
  storedModelHarness,
  withModelHarness,
  type AiHarnessSettings,
  type AiSettings,
} from "@postapad/core";

export interface HarnessTexts {
  style?: string;
  instructions?: string;
  tools?: string;
  maxTurns?: string;
  maxToolCalls?: string;
  maxReadChars?: string;
}

export interface HarnessDraft {
  provider: string;
  model: string | null;
  texts: HarnessTexts;
}

export const HARNESS_NUMBER_FIELDS = ["maxTurns", "maxToolCalls", "maxReadChars"] as const;
export const HARNESS_INSTRUCTION_LIMIT = AI_HARNESS_INSTRUCTION_CHARS;

export function harnessToTexts(h: AiHarnessSettings): HarnessTexts {
  const out: HarnessTexts = {};
  if (h.style !== undefined) out.style = h.style;
  if (h.instructions !== undefined) out.instructions = h.instructions;
  if (h.tools !== undefined) out.tools = h.tools;
  for (const k of HARNESS_NUMBER_FIELDS) {
    const v = h.budgets?.[k];
    if (v !== undefined) out[k] = String(v);
  }
  return out;
}

/** The stored settings the texts mean (invalid or empty fields are left unset). */
export function textsToHarness(t: HarnessTexts): AiHarnessSettings {
  const raw: Record<string, unknown> = {};
  if (t.style) raw.style = t.style;
  if (t.instructions) raw.instructions = t.instructions;
  if (t.tools) raw.tools = t.tools;
  const budgets: Record<string, number> = {};
  for (const k of HARNESS_NUMBER_FIELDS) {
    const text = (t[k] ?? "").trim();
    if (/^\d{1,9}$/.test(text)) budgets[k] = Number(text);
  }
  raw.budgets = budgets;
  return normalizeHarnessSettings(raw);
}

export const storedHarnessTexts = (
  ai: AiSettings,
  provider: string,
  model: string | null,
): HarnessTexts => harnessToTexts(storedModelHarness(ai, provider, model));

const same = (a: AiHarnessSettings, b: AiHarnessSettings): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

export const harnessDraftChanged = (ai: AiSettings, d: HarnessDraft): boolean =>
  !same(textsToHarness(d.texts), storedModelHarness(ai, d.provider, d.model));

/** Applies every changed harness draft. */
export function applyHarnessDrafts(ai: AiSettings, drafts: Iterable<HarnessDraft>): AiSettings {
  let next = ai;
  for (const d of drafts)
    if (harnessDraftChanged(ai, d))
      next = withModelHarness(next, d.provider, d.model, textsToHarness(d.texts));
  return next;
}
