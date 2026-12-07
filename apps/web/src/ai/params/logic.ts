// The model settings dialog without the DOM: field texts <-> parameter values, validation messages, the draft of
// every provider + model the user touched, the model list, placeholders and the plain-language labels.
import {
  AI_PARAM_LIMITS,
  CHARS_PER_TOKEN_KOREAN,
  CHARS_PER_TOKEN_LATIN,
  fallbackInputChars,
  inputRoom,
  aiParamGroup,
  aiParamRange,
  aiParamsForKind,
  checkParamValue,
  storedModelParams,
  withModelParams,
  type AiModelDetails,
  type AiModelInfo,
  type AiModelParams,
  type AiParamKey,
  type AiParamSpec,
  type AiProviderConfig,
  type AiProviderKind,
  type AiSettings,
} from "@postapad/core";
import { t } from "../../i18n";

/** What the user typed or picked, per parameter. A missing or empty entry = not set (the default applies). */
export type FieldTexts = Partial<Record<AiParamKey, string>>;

/** The parameters of one provider + model being edited (`model: null` = all models on the provider). */
export interface Draft {
  provider: string;
  model: string | null;
  texts: FieldTexts;
}

export const draftKey = (provider: string, model: string | null): string =>
  `${provider}\u0000${model ?? ""}`;

/** Stored values as field texts. */
export function paramsToTexts(p: AiModelParams): FieldTexts {
  const out: FieldTexts = {};
  for (const [k, v] of Object.entries(p) as [AiParamKey, unknown][]) {
    if (v === undefined) continue;
    if (Array.isArray(v)) out[k] = (v as string[]).join("\n");
    else if (typeof v === "boolean") out[k] = v ? "true" : "false";
    else if (typeof v === "number" || typeof v === "string") out[k] = String(v);
  }
  return out;
}

/** The texts with empty entries removed, so "typed then cleared" equals "never set". */
function compact(texts: FieldTexts): FieldTexts {
  const out: FieldTexts = {};
  for (const [k, v] of Object.entries(texts) as [AiParamKey, string | undefined][]) {
    if (v !== undefined && v.trim() !== "") out[k] = v;
  }
  return out;
}

const sameTexts = (a: FieldTexts, b: FieldTexts): boolean => {
  const x = compact(a);
  const y = compact(b);
  const kx = Object.keys(x);
  return (
    kx.length === Object.keys(y).length &&
    kx.every((k) => x[k as AiParamKey] === y[k as AiParamKey])
  );
};

export type ParseResult = { ok: true; value: unknown } | { ok: false; error: string };

const fmt = (n: number): string => n.toLocaleString("en-US");

/** One field: empty = not set (value undefined); otherwise the checked value or a message saying what fits. */
export function parseField(spec: AiParamSpec, kind: AiProviderKind, text: string): ParseResult {
  const s = text.trim();
  if (s === "") return { ok: true, value: undefined };
  let raw: unknown = s;
  switch (spec.type) {
    case "float":
    case "int": {
      const norm = s.replace(",", ".");
      const ok = spec.type === "int" ? /^-?\d+$/.test(norm) : /^-?(\d+\.?\d*|\.\d+)$/.test(norm);
      raw = ok ? Number(norm) : NaN;
      break;
    }
    case "bool":
      raw = s === "true" ? true : s === "false" ? false : s;
      break;
    case "stop":
      raw = text.split(/\r?\n/).filter((l) => l !== "");
      break;
    default:
      break;
  }
  const v = checkParamValue(spec, kind, raw);
  if (v !== undefined) return { ok: true, value: v };
  return { ok: false, error: fieldError(spec, kind) };
}

function fieldError(spec: AiParamSpec, kind: AiProviderKind): string {
  const { min, max } = aiParamRange(spec, kind);
  switch (spec.type) {
    case "float":
      return t("ai.params.err.number", "Use a number from {min} to {max}.", {
        min: String(min),
        max: String(max),
      });
    case "int":
      return t("ai.params.err.int", "Use a whole number from {min} to {max}.", {
        min: fmt(min ?? 0),
        max: fmt(max ?? 0),
      });
    case "stop":
      return t("ai.params.err.stop", "Up to {n} lines, each at most {len} characters.", {
        n: Math.min(max ?? AI_PARAM_LIMITS.stopCount, AI_PARAM_LIMITS.stopCount),
        len: AI_PARAM_LIMITS.stopLength,
      });
    case "duration":
      return t("ai.params.err.duration", "Use a time such as 5m, 1h or 30s, or -1 or 0.");
    default:
      return t("ai.params.err.choice", "Pick one of the choices.");
  }
}

/** Every field of a draft parsed for `kind`: the parameters, or a message per invalid field. */
export function parseTexts(
  kind: AiProviderKind,
  texts: FieldTexts,
): { params: AiModelParams; errors: Partial<Record<AiParamKey, string>> } {
  const params: Record<string, unknown> = {};
  const errors: Partial<Record<AiParamKey, string>> = {};
  for (const spec of aiParamsForKind(kind)) {
    const text = texts[spec.key];
    if (text === undefined) continue;
    const r = parseField(spec, kind, text);
    if (!r.ok) errors[spec.key] = r.error;
    else if (r.value !== undefined) params[spec.key] = r.value;
  }
  return { params: params, errors };
}

/** The texts a draft starts from: what is stored for this provider + model. */
export const storedTexts = (ai: AiSettings, provider: string, model: string | null): FieldTexts =>
  paramsToTexts(storedModelParams(ai, provider, model));

/** True when the draft differs from what is stored. */
export const draftChanged = (ai: AiSettings, d: Draft): boolean =>
  !sameTexts(d.texts, storedTexts(ai, d.provider, d.model));

/** True when this provider + model has values of its own (in the draft when one exists, else stored). */
export function hasOwnValues(
  ai: AiSettings,
  drafts: ReadonlyMap<string, Draft>,
  provider: string,
  model: string | null,
): boolean {
  const d = drafts.get(draftKey(provider, model));
  if (d) return Object.keys(compact(d.texts)).length > 0;
  return ai.profiles.some((p) => p.provider === provider && p.model === model);
}

/** What "All models" holds for a provider: its draft when one exists (valid fields only), else what is stored. */
export function inheritedParams(
  ai: AiSettings,
  drafts: ReadonlyMap<string, Draft>,
  provider: { id: string; kind: AiProviderKind },
): AiModelParams {
  const d = drafts.get(draftKey(provider.id, null));
  return d ? parseTexts(provider.kind, d.texts).params : storedModelParams(ai, provider.id, null);
}

export type SaveResult =
  | { ok: true; ai: AiSettings }
  | { ok: false; invalid: { provider: string; model: string | null; key: AiParamKey }[] };

/** Applies every changed draft; refuses (and names the fields) when any value is invalid. */
export function applyDrafts(ai: AiSettings, drafts: Iterable<Draft>): SaveResult {
  let next = ai;
  const invalid: { provider: string; model: string | null; key: AiParamKey }[] = [];
  for (const d of drafts) {
    const p = ai.providers.find((x) => x.id === d.provider);
    if (!p || !draftChanged(ai, d)) continue;
    const { params, errors } = parseTexts(p.kind, d.texts);
    for (const key of Object.keys(errors) as AiParamKey[])
      invalid.push({ provider: d.provider, model: d.model, key });
    next = withModelParams(next, d.provider, d.model, params);
  }
  return invalid.length > 0 ? { ok: false, invalid } : { ok: true, ai: next };
}

export interface ModelRow {
  id: string;
  /** Display name from the provider, when it differs from the id. */
  name: string | null;
  own: boolean;
}

/**
 * Models to show for a provider: the listed ones, then the provider's chosen model, models with stored values and
 * ids the user typed, without duplicates, in that order.
 */
export function modelRows(
  ai: AiSettings,
  drafts: ReadonlyMap<string, Draft>,
  providerId: string,
  listed: readonly AiModelInfo[],
  typed: readonly string[],
): ModelRow[] {
  const out: ModelRow[] = [];
  const seen = new Set<string>();
  const add = (id: string, name: string | null): void => {
    if (id === "" || seen.has(id)) return;
    seen.add(id);
    out.push({
      id,
      name: name !== null && name !== id ? name : null,
      own: hasOwnValues(ai, drafts, providerId, id),
    });
  };
  for (const m of listed) add(m.id, m.name);
  const chosen = ai.providers.find((p) => p.id === providerId)?.model ?? null;
  if (chosen !== null) add(chosen, null);
  for (const p of ai.profiles)
    if (p.provider === providerId && p.model !== null) add(p.model, null);
  for (const d of drafts.values())
    if (d.provider === providerId && d.model !== null) add(d.model, null);
  for (const id of typed) add(id, null);
  return out;
}

/** A model id typed by the user, cleaned; null when it cannot be one. */
export function cleanModelId(text: string): string | null {
  const s = text.trim();
  // eslint-disable-next-line no-control-regex -- model ids never hold control characters
  if (s === "" || s.length > 200 || /[\u0000-\u001f\u007f]/.test(s)) return null;
  return s;
}

/**
 * Parameters of a kind split into the groups shown first and under Advanced. Provider-wide settings appear only in
 * the "All models" row (`model` null).
 */
export function groupedSpecs(
  kind: AiProviderKind,
  model: string | null = null,
): {
  common: AiParamSpec[];
  advanced: AiParamSpec[];
} {
  const all = aiParamsForKind(kind).filter((s) => s.scope !== "provider" || model === null);
  return {
    common: all.filter((s) => aiParamGroup(s, kind) === "common"),
    advanced: all.filter((s) => aiParamGroup(s, kind) === "advanced"),
  };
}

const numText = (n: number): string => (Number.isInteger(n) ? fmt(n) : String(n));

/**
 * The placeholder of a field: the value inherited from "All models" when set, else the model's own default when the
 * server told it, else "Default".
 */
export function placeholderFor(
  key: AiParamKey,
  inherited: AiModelParams,
  details: AiModelDetails | null,
): string {
  const from = (v: unknown): string | null => {
    if (v === undefined || v === null) return null;
    if (Array.isArray(v)) return (v as string[]).join(" · ");
    if (typeof v === "number") return numText(v);
    if (typeof v === "boolean") return v ? onText() : offText();
    return typeof v === "string" ? choiceLabel(v) : null;
  };
  const own = from(inherited[key]);
  if (own !== null) return t("ai.params.inherited", "{v} (all models)", { v: own });
  if (key === "think" && details?.thinkDefault) return choiceLabel(details.thinkDefault);
  const d = from(details?.defaults[key]);
  return d ?? t("ai.params.default", "Default");
}

/** A short line about the model: its limits and what it can do. Empty when nothing is known. */
export function modelInfoLine(
  details: AiModelDetails | null,
  listed: AiModelInfo | undefined,
): string {
  const parts: string[] = [];
  const ctx = details?.contextLength ?? listed?.contextLength ?? null;
  if (ctx !== null)
    parts.push(t("ai.params.info.context", "Context up to {n} tokens", { n: fmt(ctx) }));
  const out = details?.maxOutputTokens ?? listed?.maxOutputTokens ?? null;
  if (out !== null)
    parts.push(t("ai.params.info.output", "answers up to {n} tokens", { n: fmt(out) }));
  for (const c of details?.capabilities ?? []) {
    if (c === "tools") parts.push(t("ai.params.cap.tools", "can use tools"));
    else if (c === "thinking") parts.push(t("ai.params.cap.thinking", "can think"));
    else if (c === "vision") parts.push(t("ai.params.cap.vision", "sees images"));
  }
  return parts.join(" · ");
}

// ---------------------------------------------------------------------------------------------------------------
// Words

export const onText = (): string => t("ai.params.on", "On");
export const offText = (): string => t("ai.params.off", "Off");

/** Display text of a `think`, `effort` or switch value. Unknown level names are shown as the server spells them. */
export function choiceLabel(v: string): string {
  switch (v) {
    case "on":
    case "true":
      return onText();
    case "off":
    case "false":
      return offText();
    case "none":
      return t("ai.params.level.none", "None");
    case "minimal":
      return t("ai.params.level.minimal", "Minimal");
    case "low":
      return t("ai.params.level.low", "Low");
    case "medium":
      return t("ai.params.level.medium", "Medium");
    case "high":
      return t("ai.params.level.high", "High");
    case "xhigh":
      return t("ai.params.level.xhigh", "Very high");
    case "max":
      return t("ai.params.level.max", "Maximum");
    default:
      return v;
  }
}

/** The parameter's name as the provider's API spells it (shown small, for people who know it). */
export function wireName(key: AiParamKey, kind: AiProviderKind): string {
  const ollama: Partial<Record<AiParamKey, string>> = {
    temperature: "temperature",
    topP: "top_p",
    topK: "top_k",
    minP: "min_p",
    maxOutputTokens: "num_predict",
    contextLength: "num_ctx",
    seed: "seed",
    stop: "stop",
    presencePenalty: "presence_penalty",
    frequencyPenalty: "frequency_penalty",
    repeatPenalty: "repeat_penalty",
    repeatLastN: "repeat_last_n",
    think: "think",
    keepAlive: "keep_alive",
    numKeep: "num_keep",
    numBatch: "num_batch",
    numGpu: "num_gpu",
    mainGpu: "main_gpu",
    numThread: "num_thread",
    useMmap: "use_mmap",
    draftNumPredict: "draft_num_predict",
    truncate: "truncate",
    shift: "shift",
  };
  if (kind === "ollama") return ollama[key] ?? "";
  if (key === "contextLength") return "";
  if (key === "maxOutputTokens") return "max_tokens";
  if (key === "stop") return kind === "anthropic" ? "stop_sequences" : "stop";
  if (key === "effort") return kind === "anthropic" ? "effort" : "reasoning_effort";
  return ollama[key] ?? "";
}

export function paramLabel(key: AiParamKey): string {
  switch (key) {
    case "temperature":
      return t("ai.params.temperature", "Temperature");
    case "topP":
      return t("ai.params.topP", "Top P");
    case "topK":
      return t("ai.params.topK", "Top K");
    case "minP":
      return t("ai.params.minP", "Min P");
    case "maxOutputTokens":
      return t("ai.params.maxOutputTokens", "Longest answer");
    case "contextLength":
      return t("ai.params.contextLength", "Context length");
    case "seed":
      return t("ai.params.seed", "Seed");
    case "stop":
      return t("ai.params.stop", "Stop sequences");
    case "presencePenalty":
      return t("ai.params.presencePenalty", "Presence penalty");
    case "frequencyPenalty":
      return t("ai.params.frequencyPenalty", "Frequency penalty");
    case "repeatPenalty":
      return t("ai.params.repeatPenalty", "Repeat penalty");
    case "repeatLastN":
      return t("ai.params.repeatLastN", "Repeat window");
    case "effort":
      return t("ai.params.effort", "Effort");
    case "think":
      return t("ai.params.think", "Thinking");
    case "keepAlive":
      return t("ai.params.keepAlive", "Keep loaded");
    case "numKeep":
      return t("ai.params.numKeep", "Tokens to keep");
    case "numBatch":
      return t("ai.params.numBatch", "Batch size");
    case "numGpu":
      return t("ai.params.numGpu", "GPU layers");
    case "mainGpu":
      return t("ai.params.mainGpu", "Main GPU");
    case "numThread":
      return t("ai.params.numThread", "CPU threads");
    case "useMmap":
      return t("ai.params.useMmap", "Map the model file");
    case "draftNumPredict":
      return t("ai.params.draftNumPredict", "Draft tokens");
    case "truncate":
      return t("ai.params.truncate", "Cut old messages");
    case "shift":
      return t("ai.params.shift", "Shift the context");
    case "autoContextMax":
      return t("ai.params.autoContextMax", "Largest automatic context");
    case "inputChars":
      return t("ai.params.inputChars", "Longest text per request");
    case "startTimeout":
      return t("ai.params.startTimeout", "Wait for the answer to start");
    case "idleTimeout":
      return t("ai.params.idleTimeout", "Wait when the answer pauses");
  }
}

/** One plain line about what the parameter does (for this kind where it differs). */
export function paramHelp(key: AiParamKey, kind: AiProviderKind): string {
  const claudeSampling =
    kind === "anthropic"
      ? ` ${t("ai.params.help.claudeSampling", "Newer Claude models don't accept this, so leave it empty for them.")}`
      : "";
  switch (key) {
    case "temperature":
      return (
        t(
          "ai.params.help.temperature",
          "Higher gives more varied, creative answers; lower gives more focused, predictable ones.",
        ) + claudeSampling
      );
    case "topP":
      return (
        t(
          "ai.params.help.topP",
          "Picks only from the likeliest words that together reach this share. 1 means no limit.",
        ) + claudeSampling
      );
    case "topK":
      return (
        t("ai.params.help.topK", "Picks only from this many of the likeliest words.") +
        claudeSampling
      );
    case "minP":
      return t(
        "ai.params.help.minP",
        "Leaves out words far less likely than the best one. Higher leaves out more.",
      );
    case "maxOutputTokens":
      return t(
        "ai.params.help.maxOutputTokens",
        "The most tokens the model may write in one answer.",
      );
    case "contextLength":
      return kind === "ollama"
        ? t(
            "ai.params.help.contextLength",
            "How many tokens the model reads at once. Larger fits more of your note but uses more memory.",
          )
        : t(
            "ai.params.help.contextLengthLocal",
            "Decides how much of your note fits in one request. It isn't sent to the server.",
          );
    case "seed":
      return t(
        "ai.params.help.seed",
        "With the same seed and the same input, you get the same answer again.",
      );
    case "stop":
      return t(
        "ai.params.help.stop",
        "The answer stops when the model writes one of these. Put one on each line.",
      );
    case "presencePenalty":
      return t("ai.params.help.presencePenalty", "Above 0 nudges the model toward new topics.");
    case "frequencyPenalty":
      return t(
        "ai.params.help.frequencyPenalty",
        "Above 0 makes words it already used often less likely.",
      );
    case "repeatPenalty":
      return t("ai.params.help.repeatPenalty", "Above 1 makes the model repeat itself less.");
    case "repeatLastN":
      return t(
        "ai.params.help.repeatLastN",
        "How many recent tokens the repeat penalty looks at. 0 turns it off, -1 looks at the whole context.",
      );
    case "effort":
      return t(
        "ai.params.help.effort",
        "How much the model reasons before answering. Higher is slower and costs more.",
      );
    case "think":
      return t("ai.params.help.think", "Whether the model thinks before it answers, and how hard.");
    case "keepAlive":
      return t(
        "ai.params.help.keepAlive",
        "How long the model stays in memory after a request, such as 5m or 1h. -1 keeps it there, 0 unloads it at once.",
      );
    case "numKeep":
      return t(
        "ai.params.help.numKeep",
        "How many tokens from the start are kept when the context fills up.",
      );
    case "numBatch":
      return t(
        "ai.params.help.numBatch",
        "How many tokens are read at a time while the prompt loads. Larger is faster but uses more memory.",
      );
    case "numGpu":
      return t(
        "ai.params.help.numGpu",
        "How many layers of the model run on the GPU. 0 uses the CPU only.",
      );
    case "mainGpu":
      return t(
        "ai.params.help.mainGpu",
        "Which GPU to use first when there are several. 0 is the first one.",
      );
    case "numThread":
      return t(
        "ai.params.help.numThread",
        "How many CPU threads to use. Leave it empty to let the server decide.",
      );
    case "useMmap":
      return t(
        "ai.params.help.useMmap",
        "Reads the model file as it's needed instead of loading it all first.",
      );
    case "draftNumPredict":
      return t(
        "ai.params.help.draftNumPredict",
        "How many tokens a draft model guesses ahead to speed things up. 0 turns it off.",
      );
    case "truncate":
      return t(
        "ai.params.help.truncate",
        "When the conversation is longer than the context, drop the oldest messages instead of failing.",
      );
    case "shift":
      return t(
        "ai.params.help.shift",
        "When the context fills up mid-answer, drop older text and keep writing.",
      );
    case "autoContextMax":
      return t(
        "ai.params.help.autoContextMax",
        "When a model has no context length set, the app makes room for each request up to this many tokens. Larger fits longer notes but uses more memory.",
      );
    case "inputChars":
      return t(
        "ai.params.help.inputChars",
        "Leave empty to size each request from the model's context. A number here sends at most that many characters of your note.",
      );
    case "startTimeout":
      return t(
        "ai.params.help.startTimeout",
        "Minutes to wait for the first words. A large model reading a long note on a slow computer can take a while.",
      );
    case "idleTimeout":
      return t(
        "ai.params.help.idleTimeout",
        "Minutes to wait when the answer stops coming for a while. Thinking counts as progress.",
      );
  }
}

const roundDown = (n: number): number => {
  const step = n >= 100_000 ? 10_000 : n >= 10_000 ? 1_000 : 100;
  return Math.max(step, Math.floor(n / step) * step);
};

/**
 * Roughly how much text one request to the model can carry, for the line under the model's name. `context` is the
 * model's own context length when the server reported it.
 */
export function capacityLine(
  provider: Pick<AiProviderConfig, "kind" | "baseUrl">,
  params: AiModelParams,
  context: number | null,
): string {
  const room = inputRoom(provider.kind, params, context, "", fallbackInputChars(provider));
  if (room.chars !== null) {
    return params.inputChars !== undefined
      ? t(
          "ai.params.capacity.limit",
          "One request carries up to {n} characters of your note (your limit).",
          {
            n: fmt(room.chars),
          },
        )
      : t(
          "ai.params.capacity.unknown",
          "The model's context size isn't known, so one request carries up to {n} characters.",
          { n: fmt(room.chars) },
        );
  }
  const tokens = room.tokens ?? 0;
  return t(
    "ai.params.capacity",
    "One request can carry about {ko} characters of Korean text or {en} of English.",
    {
      ko: fmt(roundDown(tokens * CHARS_PER_TOKEN_KOREAN)),
      en: fmt(roundDown(tokens * CHARS_PER_TOKEN_LATIN)),
    },
  );
}
