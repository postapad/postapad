// How much text fits in one request, and how large a context window a request asks for. Pure.
//
// Token counts are estimated from the text with per-script rates measured against Ollama's own counts
// (`prompt_eval_count`) on real tokenizers, rounded towards more tokens so an estimate rarely falls short:
// Hangul / kana / CJK characters ~0.67-0.73 tokens each, Markdown and code ~0.35-0.38, English prose ~0.2.
import type { AiModelParams, AiProviderKind } from "./types";

/** Tokens per Hangul, kana or CJK character (conservative). */
export const TOKENS_PER_CJK_CHAR = 0.75;
/** Tokens per other character: Markdown and code; prose takes fewer (conservative). */
export const TOKENS_PER_OTHER_CHAR = 0.35;
/**
 * Characters per token where the text is not known yet (reading budgets, the settings dialog): Korean notes, the
 * least favourable common case (measured 1.76-1.93). English text fits about 2.8 times as many characters.
 */
export const CHARS_PER_TOKEN = 1.75;
/** Characters per token of English prose and Markdown under the estimate (for "about N characters"). */
export const CHARS_PER_TOKEN_LATIN = 1 / TOKENS_PER_OTHER_CHAR;
/** Characters per token of Korean text under the estimate (Hangul with spaces and punctuation). */
export const CHARS_PER_TOKEN_KOREAN = 1.6;

/** The largest context Ollama is asked for when the user set none (editable per provider). */
export const AUTO_CONTEXT_DEFAULT = 65_536;
/** Automatic context sizes are multiples of this. */
export const CONTEXT_STEP = 8_192;
/**
 * Room kept for the answer (thinking included) when sizing a request's context. Only used for sizing; it is never
 * sent as a limit.
 */
export const OUTPUT_RESERVE_TOKENS = 16_384;
/** Chat template, role markers and the separator around the text. */
const OVERHEAD_TOKENS = 64;
const MIN_INPUT_CHARS = 2_000;

const CJK = /[ᄀ-ᇿ぀-ヿ㄰-㆏㐀-鿿가-힯豈-﫿]/;

const charTokens = (c: string): number =>
  CJK.test(c) ? TOKENS_PER_CJK_CHAR : TOKENS_PER_OTHER_CHAR;

/** Estimated tokens of a text (rounded up). */
export function estimateTokens(text: string): number {
  let n = 0;
  for (const c of text) n += charTokens(c);
  return Math.ceil(n);
}

/** Length of the longest start of `text` whose estimate is at most `tokens` (the whole text when it fits). */
export function fitChars(text: string, tokens: number): number {
  if (tokens <= 0) return 0;
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    n += charTokens(text[i]!);
    if (n > tokens) return i;
  }
  return text.length;
}

/**
 * The context window a request to the model may use, in tokens; null when unknown. An explicit context length
 * wins; Ollama otherwise grows the window per request up to the smaller of the model's own context and the
 * provider's "largest automatic context"; other servers use the model's context as they report it.
 */
export function contextWindow(
  kind: AiProviderKind,
  params: AiModelParams,
  modelContext: number | null,
): number | null {
  if (params.contextLength !== undefined) return params.contextLength;
  if (kind === "ollama") return autoCap(params, modelContext);
  return modelContext !== null && modelContext > 0 ? modelContext : null;
}

/** The largest window Ollama is asked for automatically: the provider's maximum, or the model's own if smaller. */
function autoCap(params: AiModelParams, modelContext: number | null): number {
  const cap = params.autoContextMax ?? AUTO_CONTEXT_DEFAULT;
  return modelContext !== null && modelContext > 0 ? Math.min(cap, modelContext) : cap;
}

/** Tokens kept free for the answer in a window of `window` tokens (never more than half of it). */
export const outputReserve = (params: AiModelParams, window: number): number =>
  Math.min(params.maxOutputTokens ?? OUTPUT_RESERVE_TOKENS, Math.floor(window / 2));

export interface InputRoom {
  /** Tokens left for the text after the fixed part and the answer; null when the window is unknown. */
  tokens: number | null;
  /** A character limit that applies instead (the user's own, or the fallback when the window is unknown). */
  chars: number | null;
}

/**
 * Room for the variable text of a request whose fixed part (system prompt and instruction) is `fixed`. The user's
 * own character limit wins; an unknown window falls back to `fallbackChars`.
 */
export function inputRoom(
  kind: AiProviderKind,
  params: AiModelParams,
  modelContext: number | null,
  fixed: string,
  fallbackChars: number,
): InputRoom {
  if (params.inputChars !== undefined) return { tokens: null, chars: params.inputChars };
  const window = contextWindow(kind, params, modelContext);
  if (window === null) return { tokens: null, chars: fallbackChars };
  const tokens = window - outputReserve(params, window) - estimateTokens(fixed) - OVERHEAD_TOKENS;
  return {
    tokens: Math.max(Math.ceil(MIN_INPUT_CHARS * TOKENS_PER_OTHER_CHAR), tokens),
    chars: null,
  };
}

/** How many characters of `text` fit in `room`. */
export function fitInRoom(text: string, room: InputRoom): number {
  if (room.chars !== null) return Math.min(text.length, room.chars);
  return room.tokens === null ? text.length : fitChars(text, room.tokens);
}

/** Room in characters when the text is not known yet (reading budgets): the conservative rate. */
export function roomChars(room: InputRoom): number {
  if (room.chars !== null) return room.chars;
  return room.tokens === null ? MIN_INPUT_CHARS : Math.floor(room.tokens * CHARS_PER_TOKEN);
}

/**
 * The `num_ctx` of an Ollama request that has no context length set: room for the prompt (`promptTokens`, or
 * `hint` when a longer conversation is planned) and the answer, rounded up to a multiple of `CONTEXT_STEP`,
 * capped by the model's context and the provider's automatic maximum. A model already loaded with a window that
 * is large enough keeps it, so the server does not reload it for a smaller one.
 */
export function autoNumCtx(
  promptTokens: number,
  params: AiModelParams,
  modelContext: number | null,
  loadedContext: number | null,
  hint = 0,
): number {
  const cap = autoCap(params, modelContext);
  const need = Math.max(promptTokens, hint) + outputReserve(params, cap);
  if (loadedContext !== null && loadedContext >= need) return loadedContext;
  const size = Math.max(CONTEXT_STEP, Math.ceil(need / CONTEXT_STEP) * CONTEXT_STEP);
  return Math.min(size, cap);
}

/**
 * Splits `text` into pieces that each fit `room` (an input room, or a number of tokens), cutting at a heading where
 * possible, else at a blank line, else at a line break, else anywhere. The pieces joined give the text back exactly.
 */
export function splitForRoom(text: string, room: InputRoom | number): string[] {
  const r: InputRoom = typeof room === "number" ? { tokens: room, chars: null } : room;
  const out: string[] = [];
  let rest = text;
  while (rest !== "") {
    const fit = fitInRoom(rest, r);
    if (fit >= rest.length) {
      out.push(rest);
      break;
    }
    const head = rest.slice(0, Math.max(1, fit));
    const at = cutPoint(head);
    out.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  return out;
}

/** Where to end a piece that may be at most `head`: before a heading, after a blank line or line break. */
function cutPoint(head: string): number {
  const min = Math.floor(head.length / 3); // never a tiny piece
  const heading = lastMatch(head, /\n(?=#{1,6} )/g);
  if (heading > min) return heading + 1;
  const blank = lastMatch(head, /\n[ \t]*\n/g);
  if (blank > min) return blank + 1;
  const line = head.lastIndexOf("\n");
  if (line > min) return line + 1;
  return head.length;
}

function lastMatch(s: string, re: RegExp): number {
  let at = -1;
  for (const m of s.matchAll(re)) at = m.index;
  return at;
}

/** `timeouts` for an `AiHttpRequest` carrying `req`'s waits, or nothing. */
export function withTimeouts(req: { params?: AiModelParams }): {
  timeouts?: { firstByteMs?: number; idleMs?: number };
} {
  const t = requestTimeouts(req.params ?? {});
  return t ? { timeouts: t } : {};
}

/** Network waits for a request: the user's (minutes, from the provider-wide settings) where set. */
export function requestTimeouts(
  params: AiModelParams,
): { firstByteMs?: number; idleMs?: number } | undefined {
  const out: { firstByteMs?: number; idleMs?: number } = {};
  if (params.startTimeout !== undefined) out.firstByteMs = params.startTimeout * 60_000;
  if (params.idleTimeout !== undefined) out.idleMs = params.idleTimeout * 60_000;
  return Object.keys(out).length > 0 ? out : undefined;
}
