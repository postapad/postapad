// AI settings: defaults, field-by-field normalization, endpoint rules and the "AI is available" gate. Pure.
import {
  AI_PROVIDER_KINDS,
  type AiPlatform,
  type AiProviderConfig,
  type AiProviderKind,
  type AiSettings,
  type AiTaskPref,
  type AiWebSettings,
} from "./types";
import { normalizeProfiles } from "./params";
import { DEFAULT_DREAM_SETTINGS, normalizeDreamSettings } from "./dream/score";

export const AI_LIMITS = {
  providers: 20,
  tasks: 100,
  nameLength: 60,
  modelLength: 200,
  baseUrlLength: 500,
} as const;

/**
 * Longest text input when the model's context is not known (a server that does not report it): local models
 * often have small windows.
 */
export const AI_INPUT_DEFAULTS = { remote: 400_000, local: 24_000 } as const;

/** The provider id the transport uses for requests to the search endpoint (reserved: no provider may take it). */
export const WEB_SEARCH_PROVIDER_ID = "websearch-endpoint";

export const WEB_LIMITS = {
  maxSearches: 10,
  /** Search results put into one tool result. */
  maxResults: 8,
  maxQueryChars: 400,
  maxTitleChars: 200,
  maxSnippetChars: 500,
  maxUrlChars: 2000,
  /** Largest search response read, in characters. */
  maxResponseChars: 1_000_000,
} as const;

export const DEFAULT_WEB_SETTINGS: Readonly<AiWebSettings> = {
  enabled: false,
  mode: "native",
  endpoint: "",
  askBeforeSearch: true,
  maxSearches: 3,
};

export const newWebSettings = (): AiWebSettings => ({ ...DEFAULT_WEB_SETTINGS });

/** Every field validated on its own; invalid -> default. An endpoint that fails the URL rules is dropped. */
export function normalizeWebSettings(raw: unknown): AiWebSettings {
  const out = newWebSettings();
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  const r = raw as Record<string, unknown>;
  out.enabled = r.enabled === true;
  out.mode = r.mode === "endpoint" ? "endpoint" : "native";
  if (typeof r.endpoint === "string") {
    // Both platforms' rules apply to what is stored (desktop is the wider one); each platform re-checks on use.
    const ep = checkEndpoint(r.endpoint, "desktop");
    if (ep.ok) out.endpoint = ep.url;
  }
  out.askBeforeSearch = r.askBeforeSearch !== false;
  const n = r.maxSearches;
  out.maxSearches =
    typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= WEB_LIMITS.maxSearches
      ? n
      : DEFAULT_WEB_SETTINGS.maxSearches;
  return out;
}

export const DEFAULT_AI_SETTINGS: Readonly<AiSettings> = {
  enabled: false,
  providers: [],
  defaultProvider: null,
  tasks: {},
  quickAccess: { contextMenu: false, selection: false },
  explore: false,
  autoTitle: false,
  profiles: [],
  web: { ...DEFAULT_WEB_SETTINGS },
  dream: { ...DEFAULT_DREAM_SETTINGS, exclude: [] },
};

export const newAiSettings = (): AiSettings => ({
  ...DEFAULT_AI_SETTINGS,
  providers: [],
  tasks: {},
  quickAccess: { ...DEFAULT_AI_SETTINGS.quickAccess },
  profiles: [],
  web: newWebSettings(),
  dream: { ...DEFAULT_DREAM_SETTINGS, exclude: [] },
});

export interface AiPreset {
  id: string;
  name: string;
  kind: AiProviderKind;
  baseUrl: string;
  keyRequired: boolean;
  desktopOnly: boolean;
}

/** Presets only prefill a new provider. No model ids: the user picks one from the provider's model list. */
export const AI_PRESETS: readonly AiPreset[] = [
  {
    id: "anthropic",
    name: "Claude (Anthropic)",
    kind: "anthropic",
    baseUrl: "https://api.anthropic.com",
    keyRequired: true,
    desktopOnly: false,
  },
  {
    id: "openai",
    name: "OpenAI",
    kind: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    keyRequired: true,
    desktopOnly: false,
  },
  {
    id: "ollama",
    name: "Ollama",
    kind: "ollama",
    baseUrl: "http://localhost:11434",
    keyRequired: false,
    desktopOnly: false,
  },
  {
    id: "lm-studio",
    name: "LM Studio",
    kind: "openai-compatible",
    baseUrl: "http://localhost:1234/v1",
    keyRequired: false,
    desktopOnly: false,
  },
  {
    id: "custom",
    name: "OpenAI-compatible server",
    kind: "openai-compatible",
    baseUrl: "",
    keyRequired: false,
    desktopOnly: false,
  },
  {
    id: "agy",
    name: "Antigravity CLI",
    kind: "agy-cli",
    baseUrl: "",
    keyRequired: false,
    desktopOnly: true,
  },
];

// ---------------------------------------------------------------------------------------------------------------
// Endpoints

export type EndpointScope = "loopback" | "private" | "public";

export type EndpointCheck =
  | { ok: true; url: string; origin: string; scope: EndpointScope; secure: boolean }
  | {
      ok: false;
      reason:
        | "empty"
        | "syntax"
        | "scheme"
        | "credentials"
        | "query"
        | "insecure-public"
        | "insecure-lan-web"
        | "insecure-loopback-web";
    };

const URL_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/;
const HOST_NAME_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV6_RE = /^\[[0-9a-f:.]+\]$/;
const PATH_RE = /^(?:\/[A-Za-z0-9._~!$&'()*+,;=:@%-]*)*$/;

function scopeOf(host: string, platform: AiPlatform): EndpointScope {
  if (host === "localhost" || host === "[::1]") return "loopback";
  // Browsers always resolve `*.localhost` to this computer; the desktop main process (Node) may ask DNS instead, so
  // there it is an ordinary internet name (https only), never plain http with a key to wherever DNS points.
  if (host.endsWith(".localhost")) return platform === "web" ? "loopback" : "public";
  const v4 = IPV4_RE.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 127) return "loopback";
    if (a === 100 && b >= 64 && b <= 127) return "private"; // carrier-grade NAT, Tailscale
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return "private";
    return "public";
  }
  if (host.endsWith(".local")) return "private";
  if (!host.startsWith("[") && !host.includes(".")) return "private"; // single-label name: an intranet machine
  if (/^\[f[cd][0-9a-f]{2}:/.test(host)) return "private"; // IPv6 unique local
  return "public";
}

/**
 * Normalizes a provider base URL and applies the endpoint rules: http(s) only; no user:password, query or fragment
 * (a key must never travel in a URL); plain http only to this computer (web) or this computer and the local network
 * (desktop, whose main process makes the request). Trailing slashes are removed.
 */
export function checkEndpoint(input: string, platform: AiPlatform): EndpointCheck {
  const text = input.trim();
  if (text === "") return { ok: false, reason: "empty" };
  if (text.length > AI_LIMITS.baseUrlLength) return { ok: false, reason: "syntax" };
  const m = URL_RE.exec(text);
  if (!m) return { ok: false, reason: "syntax" };
  const scheme = m[1]!.toLowerCase();
  const authority = m[2]!;
  if (scheme !== "http" && scheme !== "https") return { ok: false, reason: "scheme" };
  if (authority.includes("@")) return { ok: false, reason: "credentials" };
  if (m[4] !== undefined || m[5] !== undefined) return { ok: false, reason: "query" };
  const hp = /^(\[[^\]]*\]|[^:]*)(?::(\d{1,5}))?$/.exec(authority.toLowerCase());
  if (!hp) return { ok: false, reason: "syntax" };
  const host = hp[1]!;
  const port = hp[2];
  const v4 = IPV4_RE.exec(host);
  // The URL parser reads a numeric last label (134744072, 0x7f000001, 0x7f.1) or an octal-looking octet (010) as an
  // IP address, so the host it would contact differs from the name checked here. Refuse those spellings.
  const last = host.split(".").pop() ?? "";
  const numericAlias =
    !host.startsWith("[") &&
    ((v4?.slice(1).some((n) => n.length > 1 && n.startsWith("0")) ?? false) ||
      (v4 === null && (/^\d+$/.test(last) || /^0x[0-9a-f]*$/.test(last))));
  if (numericAlias) return { ok: false, reason: "syntax" };
  const hostOk = v4
    ? v4.slice(1).every((n) => Number(n) <= 255)
    : IPV6_RE.test(host) || HOST_NAME_RE.test(host);
  if (!hostOk) return { ok: false, reason: "syntax" };
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535))
    return { ok: false, reason: "syntax" };
  const path = m[3]!.replace(/\/+$/, "");
  if (!PATH_RE.test(path)) return { ok: false, reason: "syntax" };
  const scope = scopeOf(host, platform);
  const secure = scheme === "https";
  if (!secure && scope === "public") return { ok: false, reason: "insecure-public" };
  if (!secure && scope === "private" && platform === "web")
    return { ok: false, reason: "insecure-lan-web" };
  // The static CSP admits plain http only to the names localhost and 127.0.0.1 (browsers reject a wildcard port on
  // an IPv6 literal), so on the web any other loopback spelling could never be reached.
  if (
    !secure &&
    scope === "loopback" &&
    platform === "web" &&
    host !== "localhost" &&
    host !== "127.0.0.1"
  )
    return { ok: false, reason: "insecure-loopback-web" };
  const defaultPort = secure ? "443" : "80";
  const origin = `${scheme}://${host}${port !== undefined && port !== defaultPort ? `:${port}` : ""}`;
  return { ok: true, url: origin + path, origin, scope, secure };
}

/** True when `url` lies inside `baseUrl`: same origin and the base path followed by `/`, `?` or the end. */
export function urlInScope(baseUrl: string, url: string): boolean {
  if (baseUrl === "" || !url.startsWith(baseUrl)) return false;
  const next = url.charAt(baseUrl.length);
  return next === "" || next === "/" || next === "?";
}

/** Ollama's native API lives at the server root: a pasted OpenAI-compatible `/v1` address loses its `/v1`. */
export const ollamaBaseUrl = (url: string): string =>
  url.trim().replace(/\/+$/, "").replace(/\/v1$/, "");

// ---------------------------------------------------------------------------------------------------------------
// Normalization

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const isAiId = (v: unknown): v is string => typeof v === "string" && ID_RE.test(v);

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const cleanText = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  let flat = "";
  for (const ch of v.normalize("NFC")) {
    const c = ch.charCodeAt(0);
    flat += c < 0x20 || c === 0x7f ? " " : ch; // control characters (newlines, tabs) become spaces
  }
  const s = flat.trim();
  return s === "" ? null : s.slice(0, max);
};

/**
 * One provider entry, or null when it cannot be used on any platform (unknown kind, bad id, bad endpoint).
 * Endpoints are validated with the desktop rules (the wider set); each platform re-checks with `checkEndpoint`.
 */
export function normalizeProvider(raw: unknown): AiProviderConfig | null {
  if (!isObj(raw)) return null;
  if (!isAiId(raw.id) || raw.id === WEB_SEARCH_PROVIDER_ID) return null;
  const kind = raw.kind;
  if (typeof kind !== "string" || !(AI_PROVIDER_KINDS as readonly string[]).includes(kind))
    return null;
  let k = kind as AiProviderKind;
  const preset = isAiId(raw.preset) ? raw.preset : null;
  let rawBase = typeof raw.baseUrl === "string" ? raw.baseUrl : "";
  // An Ollama server added through the OpenAI-compatible endpoint moves to the native API (all model options).
  if (k === "openai-compatible" && preset === "ollama") k = "ollama";
  if (k === "ollama") rawBase = ollamaBaseUrl(rawBase);
  let baseUrl = "";
  if (k !== "agy-cli") {
    const ep = checkEndpoint(rawBase, "desktop");
    if (!ep.ok) return null;
    baseUrl = ep.url;
  }
  return {
    id: raw.id,
    name: cleanText(raw.name, AI_LIMITS.nameLength) ?? raw.id,
    kind: k,
    preset,
    baseUrl,
    model: cleanText(raw.model, AI_LIMITS.modelLength),
    rememberKey: raw.rememberKey === true,
  };
}

/** Longest text input for a provider whose model does not report its context. */
export function fallbackInputChars(p: Pick<AiProviderConfig, "kind" | "baseUrl">): number {
  if (p.kind === "agy-cli") return AI_INPUT_DEFAULTS.local;
  const ep = checkEndpoint(p.baseUrl, "desktop");
  return ep.ok && ep.scope === "public" ? AI_INPUT_DEFAULTS.remote : AI_INPUT_DEFAULTS.local;
}

function normalizeTask(raw: unknown, ids: ReadonlySet<string>): AiTaskPref | null {
  if (!isObj(raw)) return null;
  const p = raw.provider;
  const provider = p === "default" || p === "ask" || (isAiId(p) && ids.has(p)) ? p : "default";
  return { provider, model: cleanText(raw.model, AI_LIMITS.modelLength) };
}

/** Every field validated on its own; invalid -> default. Unknown provider references fall back to default/ask. */
export function normalizeAiSettings(raw: unknown): AiSettings {
  const out = newAiSettings();
  if (!isObj(raw)) return out;
  out.enabled = raw.enabled === true;
  const ids = new Set<string>();
  if (Array.isArray(raw.providers)) {
    for (const x of raw.providers as unknown[]) {
      if (out.providers.length >= AI_LIMITS.providers) break;
      const p = normalizeProvider(x);
      if (!p || ids.has(p.id)) continue;
      ids.add(p.id);
      out.providers.push(p);
    }
  }
  out.defaultProvider =
    isAiId(raw.defaultProvider) && ids.has(raw.defaultProvider) ? raw.defaultProvider : null;
  if (isObj(raw.tasks)) {
    for (const [skillId, v] of Object.entries(raw.tasks)) {
      if (Object.keys(out.tasks).length >= AI_LIMITS.tasks) break;
      if (!isAiId(skillId)) continue;
      const t = normalizeTask(v, ids);
      if (t) out.tasks[skillId] = t;
    }
  }
  if (isObj(raw.quickAccess)) {
    out.quickAccess = {
      contextMenu: raw.quickAccess.contextMenu === true,
      selection: raw.quickAccess.selection === true,
    };
  }
  out.explore = raw.explore === true;
  out.autoTitle = raw.autoTitle === true;
  out.profiles = normalizeProfiles(raw.profiles, out.providers, AI_LIMITS.modelLength);
  out.web = normalizeWebSettings(raw.web);
  out.dream = normalizeDreamSettings(raw.dream);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Gate and network surface

/**
 * The provider can run on this platform (kind and endpoint rules). The Antigravity CLI also needs `agyEnabled`: the
 * shell reports whether it offers the CLI at all, and a stored agy provider must not look usable while it does not.
 */
export function providerUsable(
  p: AiProviderConfig,
  platform: AiPlatform,
  agyEnabled = false,
): boolean {
  if (p.kind === "agy-cli") return platform === "desktop" && agyEnabled;
  return checkEndpoint(p.baseUrl, platform).ok;
}

/** The gate for every AI menu, button, shortcut, panel and request: on, and at least one usable provider. */
export function isAiAvailable(ai: AiSettings, platform: AiPlatform, agyEnabled = false): boolean {
  return ai.enabled && ai.providers.some((p) => providerUsable(p, platform, agyEnabled));
}

/**
 * Origins the web page may contact for AI: none while AI is unavailable, else the origins of the usable HTTP
 * providers (sorted, unique). Feeds the tightening connect-src policy. The desktop renderer contacts none (main does).
 */
export function aiConnectOrigins(ai: AiSettings, platform: AiPlatform): string[] {
  if (platform !== "web" || !isAiAvailable(ai, platform)) return [];
  const set = new Set<string>();
  for (const p of ai.providers) {
    if (p.kind === "agy-cli") continue;
    const ep = checkEndpoint(p.baseUrl, platform);
    if (ep.ok) set.add(ep.origin);
  }
  return [...set].sort();
}

/** Resolves which provider a skill uses: a provider id, or the string "ask" when the user must choose. */
export function providerForTask(ai: AiSettings, skillId: string): string {
  const pref = Object.hasOwn(ai.tasks, skillId) ? ai.tasks[skillId] : undefined;
  if (pref && pref.provider !== "default" && pref.provider !== "ask") return pref.provider;
  if (pref?.provider === "ask") return "ask";
  return ai.defaultProvider ?? "ask";
}
