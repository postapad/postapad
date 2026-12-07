// Logic of the Settings > AI section, kept out of the component so it can be tested without a DOM: settings updates
// (all pure), endpoint messages, the disclosure host list, and the two provider probes (list models, test connection).
import { isAgyEnabled } from "./agy-state";
import {
  AI_LIMITS,
  AI_PRESETS,
  checkEndpoint,
  isAiError,
  ollamaBaseUrl,
  providerUsable,
  type AiErrorKind,
  type AiModelInfo,
  type AiPlatform,
  type AiPreset,
  type AiProviderConfig,
  type AiSettings,
  type EndpointCheck,
} from "@postapad/core";
import { t } from "../i18n";
import type { AiRuntime } from "./runtime";

// ---------------------------------------------------------------------------------------------------------------
// Presets and messages

/** Presets offered in the "add provider" form, in display order (the desktop-only CLI entry has no endpoint form). */
export function formPresets(): AiPreset[] {
  const order = ["anthropic", "openai", "custom", "ollama", "lm-studio"];
  return order
    .map((id) => AI_PRESETS.find((p) => p.id === id))
    .filter((p): p is AiPreset => p !== undefined);
}

export function presetLabel(p: AiPreset): string {
  switch (p.id) {
    case "anthropic":
      return t("settings.ai.preset.anthropic", "Claude (Anthropic)");
    case "openai":
      return "OpenAI";
    case "custom":
      return t("settings.ai.preset.custom", "OpenAI-compatible server");
    case "ollama":
      return "Ollama";
    case "lm-studio":
      return "LM Studio";
    default:
      return p.name;
  }
}

type BadEndpoint = Extract<EndpointCheck, { ok: false }>["reason"];

/** Why an address is refused, in words that say what to do (differs by platform where the rule does). */
export function endpointReasonText(reason: BadEndpoint, platform: AiPlatform): string {
  switch (reason) {
    case "empty":
      return t("settings.ai.err.empty", "Enter the server address.");
    case "syntax":
      return t("settings.ai.err.syntax", "That is not a valid web address.");
    case "scheme":
      return t("settings.ai.err.scheme", "Use an address that starts with http:// or https://.");
    case "credentials":
      return t(
        "settings.ai.err.credentials",
        "Remove the user name and password from the address. The key goes in the key field.",
      );
    case "query":
      return t("settings.ai.err.query", "Remove everything after ? or # from the address.");
    case "insecure-public":
      return t(
        "settings.ai.err.insecurePublic",
        "Plain http is only allowed for servers on this computer. Use an https address.",
      );
    case "insecure-lan-web":
      return platform === "web"
        ? t(
            "settings.ai.err.insecureLanWeb",
            "The web app cannot use plain http to a server on your network. Use the desktop app or an https address.",
          )
        : t("settings.ai.err.insecureLan", "Plain http is not allowed for this address.");
    case "insecure-loopback-web":
      return t(
        "settings.ai.err.insecureLoopbackWeb",
        "For plain http to this computer, write localhost or 127.0.0.1.",
      );
  }
}

/** A short, user-facing description of a failed request. The kind is shown next to it (and used by tests). */
export function aiErrorText(kind: AiErrorKind): string {
  switch (kind) {
    case "config":
      return t(
        "settings.ai.kind.config",
        "The provider is not fully set up (address, key or model).",
      );
    case "auth":
      return t("settings.ai.kind.auth", "The server did not accept the key.");
    case "permission":
      return t(
        "settings.ai.kind.permission",
        "The key is not allowed to use this model or service.",
      );
    case "not-found":
      return t("settings.ai.kind.notFound", "The model or the address was not found.");
    case "rate-limit":
      return t("settings.ai.kind.rateLimit", "Too many requests. Try again in a moment.");
    case "overloaded":
      return t("settings.ai.kind.overloaded", "The service is busy. Try again later.");
    case "timeout":
      return t("settings.ai.kind.timeout", "The server did not answer in time.");
    case "network":
      return t("settings.ai.kind.network", "Could not reach the server.");
    case "blocked":
      return t(
        "settings.ai.kind.blocked",
        "The browser blocked the request. The server may not allow this app's address; the desktop app avoids this.",
      );
    case "context-length":
      return t("settings.ai.kind.contextLength", "The text is longer than the model accepts.");
    case "refusal":
      return t("settings.ai.kind.refusal", "The model declined to answer.");
    case "http":
      return t("settings.ai.kind.http", "The server returned an error.");
    case "bad-response":
      return t("settings.ai.kind.badResponse", "The server's answer could not be read.");
    case "aborted":
      return t("settings.ai.kind.aborted", "Cancelled.");
    case "cli":
      return t("settings.ai.kind.cli", "The local program failed.");
    case "unsupported":
      return t("settings.ai.kind.unsupported", "This provider type is not available here.");
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Settings updates (pure)

export interface NewProviderInput {
  presetId: string;
  name: string;
  baseUrl: string;
}

export type BuildResult =
  | { ok: true; provider: AiProviderConfig }
  | { ok: false; reason: BadEndpoint | "limit"; text: string };

function freshId(ai: AiSettings, base: string): string {
  const used = new Set(ai.providers.map((p) => p.id));
  const stem = base.replace(/[^a-z0-9-]/g, "").slice(0, 30) || "provider";
  if (!used.has(stem)) return stem;
  for (let n = 2; ; n++) {
    const id = `${stem}-${n}`;
    if (!used.has(id)) return id;
  }
}

/** The Antigravity CLI entry (desktop only): no endpoint, no key, no model; the executable is chosen in main. */
export function buildAgyProvider(ai: AiSettings): AiProviderConfig | null {
  if (ai.providers.length >= AI_LIMITS.providers) return null;
  if (ai.providers.some((p) => p.kind === "agy-cli")) return null;
  const preset = AI_PRESETS.find((p) => p.kind === "agy-cli");
  if (!preset) return null;
  return {
    id: freshId(ai, preset.id),
    name: t("settings.ai.agy.name", "Antigravity CLI"),
    kind: "agy-cli",
    preset: preset.id,
    baseUrl: "",
    model: "agy", // a label only: the CLI chooses its own model
    rememberKey: false,
  };
}

/** Validates the form and builds the provider entry (no key, no model yet). */
export function buildProvider(
  ai: AiSettings,
  input: NewProviderInput,
  platform: AiPlatform,
): BuildResult {
  if (ai.providers.length >= AI_LIMITS.providers) {
    return {
      ok: false,
      reason: "limit",
      text: t("settings.ai.err.limit", "You can set up at most {n} providers.", {
        n: AI_LIMITS.providers,
      }),
    };
  }
  const preset = AI_PRESETS.find((p) => p.id === input.presetId);
  const ep = checkEndpoint(
    preset?.kind === "ollama" ? ollamaBaseUrl(input.baseUrl) : input.baseUrl,
    platform,
  );
  if (!ep.ok)
    return { ok: false, reason: ep.reason, text: endpointReasonText(ep.reason, platform) };
  const name = input.name.trim().slice(0, AI_LIMITS.nameLength);
  return {
    ok: true,
    provider: {
      id: freshId(ai, input.presetId),
      name: name !== "" ? name : preset ? presetLabel(preset) : ep.origin,
      kind: preset && preset.kind !== "agy-cli" ? preset.kind : "openai-compatible",
      preset: preset?.id ?? null,
      baseUrl: ep.url,
      model: null,
      rememberKey: false, // unticked by default
    },
  };
}

export interface ProviderEditInput {
  name: string;
  baseUrl: string;
}

export type EditResult =
  | { ok: true; ai: AiSettings; originChanged: boolean }
  | { ok: false; reason: BadEndpoint | "missing"; text: string };

const originOf = (url: string): string => {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
};

/**
 * Edits the name and address of an existing provider. A key belongs to the server it was entered for: when the
 * origin changes, `originChanged` is true and the caller must remove the stored key. Command-line providers have no
 * address; only their name changes.
 */
export function editProvider(
  ai: AiSettings,
  id: string,
  input: ProviderEditInput,
  platform: AiPlatform,
): EditResult {
  const cur = ai.providers.find((p) => p.id === id);
  if (!cur) return { ok: false, reason: "missing", text: "" };
  const name = input.name.trim().slice(0, AI_LIMITS.nameLength) || cur.name;
  let baseUrl = cur.baseUrl;
  let originChanged = false;
  if (cur.kind !== "agy-cli") {
    const ep = checkEndpoint(
      cur.kind === "ollama" ? ollamaBaseUrl(input.baseUrl) : input.baseUrl,
      platform,
    );
    if (!ep.ok)
      return { ok: false, reason: ep.reason, text: endpointReasonText(ep.reason, platform) };
    baseUrl = ep.url;
    originChanged = originOf(baseUrl) !== originOf(cur.baseUrl);
  }
  return {
    ok: true,
    originChanged,
    ai: {
      ...ai,
      providers: ai.providers.map((p) => (p.id === id ? { ...p, name, baseUrl } : p)),
    },
  };
}

/** Sets a skill's provider/model choice; "default" removes the entry (the default provider rule applies). */
export function withTaskPref(
  ai: AiSettings,
  skillId: string,
  provider: string,
  model: string | null,
): AiSettings {
  const tasks: AiSettings["tasks"] = {};
  for (const [k, v] of Object.entries(ai.tasks)) if (k !== skillId) tasks[k] = v;
  if (provider === "ask" || ai.providers.some((p) => p.id === provider)) {
    tasks[skillId] = {
      provider,
      model: model !== null && model.trim() !== "" ? model.trim() : null,
    };
  }
  return { ...ai, tasks };
}

export const withEnabled = (ai: AiSettings, enabled: boolean): AiSettings => ({ ...ai, enabled });

export const withProvider = (ai: AiSettings, p: AiProviderConfig): AiSettings => ({
  ...ai,
  providers: [...ai.providers, p],
});

/** Removes a provider; a default or per-skill choice that named it falls back (default: ask each time). */
export function withoutProvider(ai: AiSettings, id: string): AiSettings {
  const tasks: AiSettings["tasks"] = {};
  for (const [k, v] of Object.entries(ai.tasks)) {
    tasks[k] = v.provider === id ? { provider: "default", model: null } : v;
  }
  return {
    ...ai,
    providers: ai.providers.filter((p) => p.id !== id),
    defaultProvider: ai.defaultProvider === id ? null : ai.defaultProvider,
    tasks,
  };
}

export const withProviderPatch = (
  ai: AiSettings,
  id: string,
  patch: Partial<Pick<AiProviderConfig, "model" | "rememberKey">>,
): AiSettings => ({
  ...ai,
  providers: ai.providers.map((p) => (p.id === id ? { ...p, ...patch } : p)),
});

export const withDefaultProvider = (ai: AiSettings, id: string | null): AiSettings => ({
  ...ai,
  defaultProvider: id !== null && ai.providers.some((p) => p.id === id) ? id : null,
});

// ---------------------------------------------------------------------------------------------------------------
// Disclosure and reload prompt

const hostOf = (p: AiProviderConfig): string => {
  try {
    return new URL(p.baseUrl).host;
  } catch {
    return p.baseUrl;
  }
};

/** Hosts that text can go to: the default provider, or every usable provider while there is none ("ask"). */
export function disclosureHosts(ai: AiSettings, platform: AiPlatform): string[] {
  const usable = ai.providers.filter(
    (p) => p.baseUrl !== "" && providerUsable(p, platform, isAgyEnabled()),
  );
  const chosen = usable.filter((p) => p.id === ai.defaultProvider);
  return [...new Set((chosen.length > 0 ? chosen : usable).map(hostOf))];
}

/** Origins whose use needs a reload first (the page's network lock or desktop declaration was made without them). */
export const originsNeedingReload = (
  origins: readonly string[],
  needsReload: (origin: string) => boolean,
): string[] => origins.filter(needsReload);

/** Whether this provider's server address needs the app reloaded before it may be used. */
export function providerNeedsReload(
  baseUrl: string,
  needsReload: (origin: string) => boolean,
): boolean {
  try {
    return needsReload(new URL(baseUrl).origin);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Probes

/** "reload": the page has to be reloaded before it may connect to this server, so no request was made. */
export type ProbeFailKind = AiErrorKind | "reload";
export type ModelsResult = { ok: true; models: AiModelInfo[] } | { ok: false; kind: ProbeFailKind };
export type TestResult = { ok: true; model: string } | { ok: false; kind: ProbeFailKind };

export function probeErrorText(kind: ProbeFailKind): string {
  return kind === "reload"
    ? t("settings.ai.reload.need", "To use this server, the app needs a quick reload.")
    : aiErrorText(kind);
}

const errorKind = (e: unknown): AiErrorKind => (isAiError(e) ? e.kind : "network");

/** Asks the provider for its model ids (one request). */
export async function listProviderModels(
  runtime: AiRuntime | null,
  ai: AiSettings,
  providerId: string,
  signal: AbortSignal,
  needsReload = false,
): Promise<ModelsResult> {
  if (needsReload) return { ok: false, kind: "reload" };
  if (!runtime) return { ok: false, kind: "config" };
  try {
    const models = await runtime.registry.get(ai, providerId).listModels(signal);
    return { ok: true, models };
  } catch (e) {
    return { ok: false, kind: errorKind(e) };
  }
}

/** One tiny request with the chosen model; ok means the address, key and model all work. */
export async function testProvider(
  runtime: AiRuntime | null,
  ai: AiSettings,
  providerId: string,
  signal: AbortSignal,
  needsReload = false,
): Promise<TestResult> {
  if (needsReload) return { ok: false, kind: "reload" };
  const model = ai.providers.find((p) => p.id === providerId)?.model ?? null;
  if (!runtime || model === null) return { ok: false, kind: "config" };
  try {
    const res = await runtime.registry.get(ai, providerId).chat(
      {
        model,
        system: null,
        messages: [{ role: "user", content: "Reply with the word OK." }],
        maxTokens: 16,
        effort: null,
        stopSequences: [],
      },
      signal,
      () => undefined,
    );
    return { ok: true, model: res.model || model };
  } catch (e) {
    return { ok: false, kind: errorKind(e) };
  }
}
