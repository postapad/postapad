// Model parameters (temperature, context length, ...): the catalog of what each provider kind accepts, their
// validation, the per-model profiles stored in settings, and how a profile shapes a request. Pure.
// Every parameter is optional: a field that is absent is not sent, so the server or the model decides.
import type {
  AiChatRequest,
  AiModelParams,
  AiModelProfile,
  AiProviderConfig,
  AiProviderKind,
  AiSettings,
} from "./types";
import { isEmptyHarness, normalizeHarnessSettings } from "./harness-settings";

export type AiParamKey = keyof AiModelParams;
export type AiParamType = "float" | "int" | "bool" | "stop" | "duration" | "think" | "effort";

/** How one provider kind takes a parameter, where it differs from the spec's defaults. */
export interface AiParamKindSpec {
  min?: number;
  max?: number;
  /** Allowed values of an `effort` parameter. */
  choices?: readonly string[];
  /** Overrides the spec's group (e.g. a parameter most models of this kind refuse goes under advanced). */
  group?: "common" | "advanced";
}

export interface AiParamSpec {
  key: AiParamKey;
  type: AiParamType;
  /** Shown first ("common") or under the collapsed advanced area. */
  group: "common" | "advanced";
  /** Provider kinds that accept the parameter, with a kind-specific range where it differs. */
  kinds: Partial<Record<AiProviderKind, AiParamKindSpec>>;
  min?: number;
  max?: number;
  /** Input step for number fields. */
  step?: number;
  /** "provider": set once for all models of a provider (the "All models" row), not per model. */
  scope?: "provider";
}

/** Values of `effort`, from least to most reasoning. Which ones a kind offers is in its catalog entry. */
export const AI_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type AiEffort = (typeof AI_EFFORTS)[number];

const INT32 = 2_147_483_647;

/**
 * Every parameter, in display order. Ranges follow the providers' documented limits; values outside them are
 * refused by the form and dropped by normalization. `contextLength` is sent to Ollama (`num_ctx`) and, for every
 * kind, sizes how much text the app puts into one request.
 */
export const AI_PARAM_SPECS: readonly AiParamSpec[] = [
  {
    key: "temperature",
    type: "float",
    group: "common",
    min: 0,
    max: 2,
    step: 0.05,
    // Current Claude models refuse sampling parameters; older ones accept them.
    kinds: { ollama: {}, "openai-compatible": {}, anthropic: { max: 1, group: "advanced" } },
  },
  {
    key: "topP",
    type: "float",
    group: "common",
    min: 0,
    max: 1,
    step: 0.01,
    kinds: { ollama: {}, "openai-compatible": {}, anthropic: { group: "advanced" } },
  },
  {
    key: "topK",
    type: "int",
    group: "common",
    min: 1,
    max: 1000,
    // Not part of the OpenAI API; llama.cpp, vLLM and LM Studio accept it.
    kinds: {
      ollama: {},
      anthropic: { group: "advanced" },
      "openai-compatible": { group: "advanced" },
    },
  },
  {
    key: "maxOutputTokens",
    type: "int",
    group: "common",
    min: 1,
    max: 1_000_000,
    kinds: { ollama: {}, "openai-compatible": {}, anthropic: {} },
  },
  {
    key: "contextLength",
    type: "int",
    group: "common",
    min: 512,
    max: 10_000_000,
    kinds: { ollama: {}, "openai-compatible": {}, anthropic: {} },
  },
  {
    key: "think",
    type: "think",
    group: "common",
    kinds: { ollama: {} },
  },
  {
    key: "effort",
    type: "effort",
    group: "common",
    kinds: {
      anthropic: { choices: ["low", "medium", "high", "xhigh", "max"] },
      "openai-compatible": { choices: ["none", "minimal", "low", "medium", "high", "xhigh"] },
    },
  },
  {
    key: "seed",
    type: "int",
    group: "common",
    min: 0,
    max: INT32,
    kinds: { ollama: {}, "openai-compatible": {} },
  },
  {
    key: "stop",
    type: "stop",
    group: "common",
    kinds: { ollama: {}, "openai-compatible": { max: 4 }, anthropic: {} },
  },
  // Not part of the OpenAI API; llama.cpp, vLLM and LM Studio accept it.
  {
    key: "minP",
    type: "float",
    group: "advanced",
    min: 0,
    max: 1,
    step: 0.01,
    kinds: { ollama: {}, "openai-compatible": {} },
  },
  {
    key: "repeatPenalty",
    type: "float",
    group: "advanced",
    min: 0,
    max: 2,
    step: 0.05,
    kinds: { ollama: {} },
  },
  {
    key: "repeatLastN",
    type: "int",
    group: "advanced",
    min: -1,
    max: 1_000_000,
    kinds: { ollama: {} },
  },
  {
    key: "presencePenalty",
    type: "float",
    group: "advanced",
    min: -2,
    max: 2,
    step: 0.1,
    kinds: { ollama: {}, "openai-compatible": {} },
  },
  {
    key: "frequencyPenalty",
    type: "float",
    group: "advanced",
    min: -2,
    max: 2,
    step: 0.1,
    kinds: { ollama: {}, "openai-compatible": {} },
  },
  { key: "keepAlive", type: "duration", group: "advanced", kinds: { ollama: {} } },
  {
    key: "numKeep",
    type: "int",
    group: "advanced",
    min: -1,
    max: 1_000_000,
    kinds: { ollama: {} },
  },
  { key: "numBatch", type: "int", group: "advanced", min: 1, max: 65_536, kinds: { ollama: {} } },
  { key: "numGpu", type: "int", group: "advanced", min: 0, max: 1000, kinds: { ollama: {} } },
  { key: "mainGpu", type: "int", group: "advanced", min: 0, max: 64, kinds: { ollama: {} } },
  { key: "numThread", type: "int", group: "advanced", min: 1, max: 1024, kinds: { ollama: {} } },
  { key: "useMmap", type: "bool", group: "advanced", kinds: { ollama: {} } },
  {
    key: "draftNumPredict",
    type: "int",
    group: "advanced",
    min: 0,
    max: 64,
    kinds: { ollama: {} },
  },
  { key: "truncate", type: "bool", group: "advanced", kinds: { ollama: {} } },
  { key: "shift", type: "bool", group: "advanced", kinds: { ollama: {} } },
  // Provider-wide settings (the "All models" row only).
  {
    key: "autoContextMax",
    type: "int",
    group: "common",
    scope: "provider",
    min: 2_048,
    max: 10_000_000,
    kinds: { ollama: {} },
  },
  {
    key: "inputChars",
    type: "int",
    group: "advanced",
    scope: "provider",
    min: 2_000,
    max: 4_000_000,
    kinds: { ollama: {}, "openai-compatible": {}, anthropic: {} },
  },
  {
    key: "startTimeout",
    type: "int",
    group: "advanced",
    scope: "provider",
    min: 1,
    max: 120,
    kinds: { ollama: {}, "openai-compatible": {}, anthropic: {} },
  },
  {
    key: "idleTimeout",
    type: "int",
    group: "advanced",
    scope: "provider",
    min: 1,
    max: 60,
    kinds: { ollama: {}, "openai-compatible": {}, anthropic: {} },
  },
];

const SPEC_BY_KEY: ReadonlyMap<AiParamKey, AiParamSpec> = new Map(
  AI_PARAM_SPECS.map((s) => [s.key, s]),
);

export const aiParamSpec = (key: AiParamKey): AiParamSpec | undefined => SPEC_BY_KEY.get(key);

/** The parameters a provider kind accepts, in display order. */
export const aiParamsForKind = (kind: AiProviderKind): AiParamSpec[] =>
  AI_PARAM_SPECS.filter((s) => s.kinds[kind] !== undefined);

/** Where the parameter is shown for `kind`. */
export const aiParamGroup = (spec: AiParamSpec, kind: AiProviderKind): "common" | "advanced" =>
  spec.kinds[kind]?.group ?? spec.group;

/** Range of a number parameter for a kind (the kind-specific bound where one is given). */
export function aiParamRange(
  spec: AiParamSpec,
  kind: AiProviderKind,
): { min: number | undefined; max: number | undefined } {
  const k = spec.kinds[kind];
  return { min: k?.min ?? spec.min, max: k?.max ?? spec.max };
}

export const AI_PARAM_LIMITS = {
  profiles: 200,
  stopCount: 16,
  stopLength: 100,
  thinkLength: 20,
} as const;

/** Go duration (`5m`, `1h30m`, `90s`) or a whole number of seconds; `-1` keeps the model loaded, `0` unloads it. */
const DURATION_RE = /^(?:-1|\d{1,9}|(?:\d{1,6}(?:\.\d{1,3})?(?:ms|s|m|h)){1,4})$/;
/** A thinking level as `/api/show` lists it (`low`, `high`, ...) or `on` / `off`. */
const THINK_RE = /^[a-z][a-z0-9_-]{0,19}$/;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** One value checked against the spec for `kind`; undefined when it is invalid or not accepted by the kind. */
export function checkParamValue(
  spec: AiParamSpec,
  kind: AiProviderKind,
  value: unknown,
): AiModelParams[AiParamKey] | undefined {
  const k = spec.kinds[kind];
  if (k === undefined) return undefined;
  const { min, max } = aiParamRange(spec, kind);
  switch (spec.type) {
    case "float":
    case "int": {
      if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
      if (spec.type === "int" && !Number.isInteger(value)) return undefined;
      if ((min !== undefined && value < min) || (max !== undefined && value > max))
        return undefined;
      return value;
    }
    case "bool":
      return typeof value === "boolean" ? value : undefined;
    case "stop": {
      if (!Array.isArray(value)) return undefined;
      const limit = Math.min(max ?? AI_PARAM_LIMITS.stopCount, AI_PARAM_LIMITS.stopCount);
      const out: string[] = [];
      for (const s of value as unknown[]) {
        if (typeof s !== "string" || s === "" || s.length > AI_PARAM_LIMITS.stopLength) continue;
        if (!out.includes(s)) out.push(s);
      }
      return out.length === 0 || out.length > limit ? undefined : out;
    }
    case "duration":
      return typeof value === "string" && DURATION_RE.test(value) ? value : undefined;
    case "think":
      return typeof value === "string" && THINK_RE.test(value) ? value : undefined;
    case "effort":
      return typeof value === "string" && (k.choices ?? AI_EFFORTS).includes(value)
        ? value
        : undefined;
  }
}

/** Keeps only valid values of the parameters `kind` accepts; everything else is dropped (= not sent). */
export function normalizeModelParams(raw: unknown, kind: AiProviderKind): AiModelParams {
  const out: Record<string, unknown> = {};
  if (!isObj(raw)) return out;
  for (const spec of AI_PARAM_SPECS) {
    if (!Object.hasOwn(raw, spec.key)) continue;
    const v = checkParamValue(spec, kind, raw[spec.key]);
    if (v !== undefined) out[spec.key] = v;
  }
  return out;
}

export const isEmptyParams = (p: AiModelParams): boolean => Object.keys(p).length === 0;

/**
 * Profiles kept: valid shape, an existing provider, params cleaned for that provider's kind and harness settings normalized, no profile with neither, one
 * profile per provider + model (the first wins). `model: null` is the provider-wide fallback.
 */
export function normalizeProfiles(
  raw: unknown,
  providers: readonly Pick<AiProviderConfig, "id" | "kind">[],
  modelLength: number,
): AiModelProfile[] {
  if (!Array.isArray(raw)) return [];
  const kinds = new Map(providers.map((p) => [p.id, p.kind]));
  const seen = new Set<string>();
  const out: AiModelProfile[] = [];
  for (const x of raw as unknown[]) {
    if (out.length >= AI_PARAM_LIMITS.profiles) break;
    if (!isObj(x) || typeof x.provider !== "string") continue;
    const kind = kinds.get(x.provider);
    if (kind === undefined) continue;
    let model: string | null = null;
    if (x.model !== null) {
      if (typeof x.model !== "string") continue;
      const m = x.model.trim();
      // eslint-disable-next-line no-control-regex -- model ids never hold control characters
      if (m === "" || m.length > modelLength || /[\u0000-\u001f\u007f]/.test(m)) continue;
      model = m;
    }
    const key = `${x.provider}\u0000${model ?? ""}`;
    if (seen.has(key)) continue;
    const params = normalizeModelParams(x.params, kind);
    const harness = normalizeHarnessSettings(x.harness);
    if (isEmptyParams(params) && isEmptyHarness(harness)) continue;
    seen.add(key);
    out.push({
      provider: x.provider,
      model,
      params,
      ...(isEmptyHarness(harness) ? {} : { harness }),
    });
  }
  return out;
}

const profileOf = (
  ai: Pick<AiSettings, "profiles">,
  providerId: string,
  model: string | null,
): AiModelProfile | undefined =>
  ai.profiles.find((p) => p.provider === providerId && p.model === model);

/** The stored parameters of exactly this provider + model (`null` = the provider-wide fallback); `{}` when none. */
export function storedModelParams(
  ai: Pick<AiSettings, "profiles">,
  providerId: string,
  model: string | null,
): AiModelParams {
  return { ...(profileOf(ai, providerId, model)?.params ?? {}) };
}

/** The parameters a request to `model` uses: the provider-wide fallback, overridden field by field by the model's. */
export function modelParamsFor(
  ai: Pick<AiSettings, "profiles">,
  providerId: string,
  model: string,
): AiModelParams {
  return {
    ...storedModelParams(ai, providerId, null),
    ...storedModelParams(ai, providerId, model),
  };
}

/**
 * Settings with the profile of provider + model replaced by `params` (cleaned for the provider's kind); an empty
 * result removes the profile. Unknown provider: settings unchanged.
 */
export function withModelParams<T extends Pick<AiSettings, "profiles" | "providers">>(
  ai: T,
  providerId: string,
  model: string | null,
  params: unknown,
): T {
  const provider = ai.providers.find((p) => p.id === providerId);
  if (!provider) return ai;
  const clean = normalizeModelParams(params, provider.kind);
  const rest = ai.profiles.filter((p) => !(p.provider === providerId && p.model === model));
  const idx = ai.profiles.findIndex((p) => p.provider === providerId && p.model === model);
  const harness = idx < 0 ? undefined : ai.profiles[idx]?.harness;
  if (isEmptyParams(clean) && isEmptyHarness(harness)) return { ...ai, profiles: rest };
  const next = {
    provider: providerId,
    model,
    params: clean,
    ...(harness && !isEmptyHarness(harness) ? { harness } : {}),
  };
  const profiles = [...rest];
  profiles.splice(idx < 0 ? profiles.length : idx, 0, next);
  return { ...ai, profiles };
}

/**
 * The request with the profile applied: `maxOutputTokens` becomes `maxTokens`, `stop` joins the stop sequences,
 * `effort` replaces the request's effort, and the whole profile travels in `params` (the adapter maps the rest and
 * the "what was sent" view shows it). An empty profile leaves the request as it is.
 */
export function applyModelParams(req: AiChatRequest, params: AiModelParams): AiChatRequest {
  if (isEmptyParams(params)) return req;
  const stop = [...req.stopSequences];
  for (const s of params.stop ?? []) if (!stop.includes(s)) stop.push(s);
  return {
    ...req,
    maxTokens: params.maxOutputTokens ?? req.maxTokens,
    stopSequences: stop,
    effort: params.effort ?? req.effort,
    params: { ...params },
  };
}
