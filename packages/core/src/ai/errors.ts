// AI error taxonomy, HTTP status mapping, retry policy and secret redaction. Pure; time and randomness are injected.

export const AI_ERROR_KINDS = [
  /** Provider settings incomplete or invalid (no model, bad endpoint, no key). */
  "config",
  /** 401: key missing, wrong or revoked. */
  "auth",
  /** 403: key valid but not allowed (model access, region, organization). */
  "permission",
  /** 404: model or endpoint path not found. */
  "not-found",
  /** 429. Retryable. */
  "rate-limit",
  /** 5xx / Anthropic 529. Retryable. */
  "overloaded",
  /** No first byte, or the stream went silent, within the timeout. Retryable. */
  "timeout",
  /** The request did not complete (offline, DNS, reset). Retryable. */
  "network",
  /** The browser refused the request (CORS, mixed content, CSP); the hint explains the desktop app avoids it. */
  "blocked",
  /** The input is larger than the model accepts (400/413 with a context message). */
  "context-length",
  /** The provider declined (Claude `stop_reason: "refusal"`). */
  "refusal",
  /** Another HTTP error. */
  "http",
  /** The response could not be read (bad JSON, broken stream). */
  "bad-response",
  /** The user cancelled. */
  "aborted",
  /** The local CLI failed to start or exited with an error (desktop). */
  "cli",
  /** The provider kind or feature is not available on this platform. */
  "unsupported",
] as const;
export type AiErrorKind = (typeof AI_ERROR_KINDS)[number];

const RETRYABLE: ReadonlySet<AiErrorKind> = new Set([
  "rate-limit",
  "overloaded",
  "timeout",
  "network",
]);

export interface AiErrorInit {
  status?: number | null;
  retryAfterMs?: number | null;
  /** Output already reached the user: a retry would duplicate it, so it never happens. */
  afterOutput?: boolean;
  /** A timeout: which wait ran out and how long it was. */
  wait?: { which: "first-byte" | "idle"; ms: number };
  /** A context overflow the server measured: the input and the context, in tokens. */
  tokens?: { input: number; context: number };
}

/** The one error type every provider, transport and job uses. `message` must already be redacted. */
export class AiError extends Error {
  readonly kind: AiErrorKind;
  readonly status: number | null;
  readonly retryAfterMs: number | null;
  readonly afterOutput: boolean;
  readonly wait: { which: "first-byte" | "idle"; ms: number } | null;
  readonly tokens: { input: number; context: number } | null;

  constructor(kind: AiErrorKind, message: string, init: AiErrorInit = {}) {
    super(message);
    this.name = "AiError";
    this.kind = kind;
    this.status = init.status ?? null;
    this.retryAfterMs = init.retryAfterMs ?? null;
    this.afterOutput = init.afterOutput ?? false;
    this.wait = init.wait ?? null;
    this.tokens = init.tokens ?? null;
  }

  get retryable(): boolean {
    return RETRYABLE.has(this.kind) && !this.afterOutput;
  }
}

export const isAiError = (e: unknown): e is AiError => e instanceof AiError;

/** Timeouts and retry limits (flaky links: retry with backoff, but never after output started). */
export const AI_NETWORK = {
  /** Remote providers: time to the response head. */
  firstByteTimeoutMs: 60_000,
  /** Local servers may load the model and read a long prompt first (on a CPU that can take minutes). */
  localFirstByteTimeoutMs: 600_000,
  /** Longest silence between stream chunks. */
  idleTimeoutMs: 90_000,
  /** Local servers: longest silence between stream chunks. */
  localIdleTimeoutMs: 300_000,
  maxRetries: 2,
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  /** Longest server-requested wait honoured; longer waits fail with the error instead. */
  maxRetryAfterMs: 60_000,
} as const;

/**
 * Delay before retry number `attempt` (1 = first retry), or null when the error must not be retried.
 * Exponential backoff (base * 4^(attempt-1)) with jitter in [50%, 100%]; a server `Retry-After` wins when shorter
 * than the cap. `random` returns [0, 1).
 */
export function retryDelayMs(err: AiError, attempt: number, random: () => number): number | null {
  if (!err.retryable || attempt < 1 || attempt > AI_NETWORK.maxRetries) return null;
  if (err.retryAfterMs !== null) {
    return err.retryAfterMs > AI_NETWORK.maxRetryAfterMs ? null : Math.max(0, err.retryAfterMs);
  }
  const full = Math.min(AI_NETWORK.maxDelayMs, AI_NETWORK.baseDelayMs * 4 ** (attempt - 1));
  return Math.round(full * (0.5 + random() / 2));
}

/** `Retry-After` header: seconds or an HTTP date (relative to `nowMs`). Null when absent or unreadable. */
export function parseRetryAfter(value: string | undefined, nowMs: number): number | null {
  if (value === undefined) return null;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.max(0, t - nowMs);
}

/** A 400 from a server whose model cannot take tool definitions (Ollama and other OpenAI-compatible servers). */
const TOOLS_RE =
  /does not support tools?|tools? (?:is|are)? ?not supported|not support(?:ed)? (?:for )?tools?/i;
const CONTEXT_RE = /context|too long|too large|maximum.*tokens|token limit|prompt is too/i;

/** Reads `{error: {message}}` (Anthropic and OpenAI shapes) or `{error: "..."}` (some local servers). */
function providerMessage(body: string): string | null {
  try {
    const v: unknown = JSON.parse(body);
    if (typeof v === "object" && v !== null && "error" in v) {
      const e = v.error;
      if (typeof e === "string") return e;
      if (typeof e === "object" && e !== null && "message" in e) {
        const m = e.message;
        if (typeof m === "string") return m;
      }
    }
  } catch {
    /* not JSON */
  }
  return null;
}

/**
 * Maps a failed HTTP response to an `AiError`. `secrets` are removed from the provider's message (some servers echo
 * the key). The message is cut to 500 characters.
 */
export function errorFromHttp(
  status: number,
  body: string,
  headers: Readonly<Record<string, string>>,
  secrets: readonly string[],
  nowMs: number,
): AiError {
  const detail = redactSecrets(providerMessage(body) ?? "", secrets).slice(0, 500);
  const msg = detail === "" ? `HTTP ${String(status)}` : `HTTP ${String(status)}: ${detail}`;
  const init = { status, retryAfterMs: parseRetryAfter(headers["retry-after"], nowMs) };
  if (status === 401) return new AiError("auth", msg, init);
  if (status === 403) return new AiError("permission", msg, init);
  if (status === 404) return new AiError("not-found", msg, init);
  if (status === 408) return new AiError("timeout", msg, init);
  if (status === 413) return new AiError("context-length", msg, init);
  if (status === 429) return new AiError("rate-limit", msg, init);
  if (status === 400 && TOOLS_RE.test(detail)) return new AiError("unsupported", msg, init);
  if (status === 400 && CONTEXT_RE.test(detail)) return new AiError("context-length", msg, init);
  if (status >= 500) return new AiError("overloaded", msg, init);
  return new AiError("http", msg, init);
}

/** Token shapes masked even when the exact key is unknown (keys pasted into a prompt, echoed by a proxy). */
const KEY_PATTERNS: readonly RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
];

/** Removes the given secrets and key-shaped tokens from text meant for display, logs or debug reports. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) if (s.length >= 4) out = out.split(s).join("[key]");
  for (const re of KEY_PATTERNS) out = out.replace(re, "[key]");
  // Header or JSON-style "x-api-key: value" keeps its name, only the value is masked.
  out = out.replace(/(\bx-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/-]{8,}/gi, "$1[key]");
  return out;
}
