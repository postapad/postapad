// Anthropic Messages API over the injected transport: streaming only, raw HTTP (no SDK).
import { AiError, isAiError, redactSecrets } from "../errors";
import { withTimeouts } from "../context";
import type {
  AbortSignalLike,
  AiChatRequest,
  AiChatResult,
  AiHttpRequest,
  AiMessage,
  AiModelDetails,
  AiModelInfo,
  AiProvider,
  AiProviderConfig,
  AiProviderDeps,
  AiProviderFactory,
  AiStopReason,
  AiStreamEvent,
  AiToolCall,
  AiUsage,
} from "../types";
import {
  abortedError,
  isAborted,
  asAiError,
  asNumber,
  asString,
  dig,
  isRecord,
  parseJson,
  sendChecked,
  sseEvents,
  trimBase,
} from "./sse";

export const ANTHROPIC_VERSION = "2023-06-01";

export interface AnthropicOptions {
  /** Clock for `Retry-After` dates only (never for ordering). Default `Date.now`. */
  now?: () => number;
  /** Send the browser-access header. True on the web (default), false where the main process makes the call. */
  directBrowserAccess?: boolean;
}

interface ModelCaps {
  adaptiveThinking: boolean;
  effort: boolean;
}

const MODEL_PAGES_MAX = 10;

/**
 * `max_tokens` when the request sets no limit and the Models API did not say the model's own maximum: the largest
 * value every current Claude model accepts (the smallest current maximum is 64K).
 */
export const ANTHROPIC_FALLBACK_MAX_TOKENS = 64_000;

function readCaps(m: Record<string, unknown>): ModelCaps {
  return {
    adaptiveThinking: dig(m, "capabilities", "thinking", "types", "adaptive", "supported") === true,
    effort: dig(m, "capabilities", "effort", "supported") === true,
  };
}

/** Context window and output cap from a Models API entry (`max_input_tokens`, `max_tokens`). */
function limitsOf(
  m: Record<string, unknown>,
): Pick<AiModelInfo, "contextLength" | "maxOutputTokens"> {
  const ctx = asNumber(m.max_input_tokens);
  const out = asNumber(m.max_tokens);
  return {
    ...(ctx !== null && ctx > 0 ? { contextLength: ctx } : {}),
    ...(out !== null && out > 0 ? { maxOutputTokens: out } : {}),
  };
}

function stopReason(raw: string | null): AiStopReason {
  switch (raw) {
    case "end_turn":
      return "end";
    case "max_tokens":
      return "max-tokens";
    case "stop_sequence":
      return "stop-sequence";
    case "refusal":
      return "refusal";
    case "tool_use":
      return "tool-use";
    default:
      return "other";
  }
}

/** Messages API content for one message: plain text, or blocks when tools are involved. */
function messageContent(m: AiMessage): unknown {
  if (m.role === "assistant") {
    // Our own blocks, unchanged (thinking blocks are valid only as received).
    if (Array.isArray(m.replay)) return m.replay;
    const calls = m.toolCalls ?? [];
    if (calls.length === 0) return m.content;
    const blocks: unknown[] = [];
    if (m.content !== "") blocks.push({ type: "text", text: m.content });
    for (const c of calls)
      blocks.push({ type: "tool_use", id: c.id, name: c.name, input: c.input ?? {} });
    return blocks;
  }
  const results = m.toolResults ?? [];
  if (results.length === 0) return m.content;
  // Every result first, in one message; then the text (a budget notice) after them.
  const blocks: unknown[] = results.map((r) => ({
    type: "tool_result",
    tool_use_id: r.callId,
    content: r.content === "" ? "(empty)" : r.content,
    ...(r.isError ? { is_error: true } : {}),
  }));
  if (m.content !== "") blocks.push({ type: "text", text: m.content });
  return blocks;
}

/** A content block being streamed, by index. */
interface OpenBlock {
  block: Record<string, unknown>;
  json: string;
}

function parseToolInput(json: string): Record<string, unknown> | null {
  if (json.trim() === "") return {};
  const v = parseJson(json);
  return isRecord(v) ? v : null;
}

function streamError(data: unknown, secrets: readonly string[], afterOutput: boolean): AiError {
  const type = asString(dig(data, "error", "type"));
  const message = redactSecrets(asString(dig(data, "error", "message")) ?? "", secrets).slice(
    0,
    500,
  );
  const msg = message === "" ? "Provider error" : message;
  const init = { afterOutput };
  if (type === "overloaded_error") return new AiError("overloaded", msg, init);
  if (type === "rate_limit_error") return new AiError("rate-limit", msg, init);
  if (type === "authentication_error") return new AiError("auth", msg, init);
  if (type === "permission_error") return new AiError("permission", msg, init);
  if (type === "not_found_error") return new AiError("not-found", msg, init);
  if (type === "timeout_error") return new AiError("timeout", msg, init);
  return new AiError("http", msg, init);
}

export function createAnthropicProvider(options: AnthropicOptions = {}): AiProviderFactory {
  const now = options.now ?? ((): number => Date.now());
  const browser = options.directBrowserAccess ?? true;

  return (config: AiProviderConfig, deps: AiProviderDeps): AiProvider => {
    const base = trimBase(config.baseUrl);
    const caps = new Map<string, ModelCaps>();
    /** The model's own largest answer (`max_tokens` of the Models API), once known. */
    const maxOut = new Map<string, number>();

    const headers = async (): Promise<{ headers: Record<string, string>; secrets: string[] }> => {
      const key = await deps.keys.forRequest(config.id);
      if (key === null) throw new AiError("config", "No API key is set for this provider.");
      const h: Record<string, string> = {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": ANTHROPIC_VERSION,
      };
      if (browser) h["anthropic-dangerous-direct-browser-access"] = "true";
      return { headers: h, secrets: [key] };
    };

    const listModels = async (signal: AbortSignalLike): Promise<AiModelInfo[]> => {
      const { headers: h, secrets } = await headers();
      const out: AiModelInfo[] = [];
      let after: string | null = null;
      for (let page = 0; page < MODEL_PAGES_MAX; page++) {
        const req: AiHttpRequest = {
          providerId: config.id,
          method: "GET",
          url: `${base}/v1/models?limit=1000${after === null ? "" : `&after_id=${encodeURIComponent(after)}`}`,
          headers: h,
          body: null,
        };
        const res = await sendChecked(deps.transport, req, signal, secrets, now());
        let text = "";
        try {
          for await (const c of res.body) text += c;
        } catch (e) {
          throw isAborted(signal) ? abortedError() : asAiError(e, secrets, false);
        }
        if (isAborted(signal)) throw abortedError();
        const json = parseJson(text);
        const data = dig(json, "data");
        if (!Array.isArray(data)) throw new AiError("bad-response", "Unreadable model list.");
        for (const m of data as unknown[]) {
          if (!isRecord(m)) continue;
          const id = asString(m.id);
          if (id === null) continue;
          caps.set(id, readCaps(m));
          const limits = limitsOf(m);
          if (limits.maxOutputTokens !== undefined) maxOut.set(id, limits.maxOutputTokens);
          out.push({ id, name: asString(m.display_name), ...limits });
        }
        const more = dig(json, "has_more") === true;
        after = asString(dig(json, "last_id"));
        if (!more || after === null) break;
      }
      return out;
    };

    const describeModel = async (
      model: string,
      signal: AbortSignalLike,
    ): Promise<AiModelDetails> => {
      const { headers: h, secrets } = await headers();
      const req: AiHttpRequest = {
        providerId: config.id,
        method: "GET",
        url: `${base}/v1/models/${encodeURIComponent(model)}`,
        headers: h,
        body: null,
      };
      const res = await sendChecked(deps.transport, req, signal, secrets, now());
      let text = "";
      try {
        for await (const c of res.body) text += c;
      } catch (e) {
        throw isAborted(signal) ? abortedError() : asAiError(e, secrets, false);
      }
      if (isAborted(signal)) throw abortedError();
      const m = parseJson(text);
      if (!isRecord(m)) throw new AiError("bad-response", "Unreadable model details.");
      caps.set(model, readCaps(m));
      const limits = limitsOf(m);
      if (limits.maxOutputTokens !== undefined) maxOut.set(model, limits.maxOutputTokens);
      const capObj = dig(m, "capabilities");
      const capabilities = isRecord(capObj)
        ? Object.keys(capObj).filter((k) => dig(capObj, k, "supported") === true)
        : [];
      return {
        id: model,
        contextLength: limits.contextLength ?? null,
        maxOutputTokens: limits.maxOutputTokens ?? null,
        defaults: {},
        thinkValues: null,
        thinkDefault: null,
        capabilities,
      };
    };

    /** No limit set: the model's own maximum, asked once from the Models API; the fallback when that fails. */
    const answerLimit = async (req: AiChatRequest, signal: AbortSignalLike): Promise<number> => {
      if (req.maxTokens !== null) return req.maxTokens;
      if (!maxOut.has(req.model)) {
        try {
          await describeModel(req.model, signal);
        } catch (e) {
          if (isAborted(signal)) throw abortedError();
          if (isAiError(e) && (e.kind === "auth" || e.kind === "config")) throw e;
          maxOut.set(req.model, ANTHROPIC_FALLBACK_MAX_TOKENS);
        }
      }
      return maxOut.get(req.model) ?? ANTHROPIC_FALLBACK_MAX_TOKENS;
    };

    const buildBody = (req: AiChatRequest, maxTokens: number): string => {
      const c = caps.get(req.model);
      const body: Record<string, unknown> = {
        model: req.model,
        max_tokens: maxTokens,
        stream: true,
        messages: req.messages.map((m) => ({ role: m.role, content: messageContent(m) })),
      };
      const tools = req.tools ?? [];
      if (tools.length > 0) {
        body.tools = tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema,
        }));
        if (req.toolChoice === "none") body.tool_choice = { type: "none" };
      }
      if (req.system !== null && req.system !== "") body.system = req.system;
      if (req.stopSequences.length > 0) body.stop_sequences = req.stopSequences;
      // Only what the model's listed capabilities accept; unknown model = plain request.
      if (c?.adaptiveThinking === true) body.thinking = { type: "adaptive", display: "summarized" };
      // An effort or sampling value the user set in the model's profile is always sent (the API says when the
      // model refuses it); the request's own effort hint only where the model lists effort support.
      const p = req.params ?? {};
      if (p.effort !== undefined) body.output_config = { effort: p.effort };
      else if (c?.effort === true && req.effort !== null)
        body.output_config = { effort: req.effort };
      if (p.temperature !== undefined) body.temperature = p.temperature;
      if (p.topP !== undefined) body.top_p = p.topP;
      if (p.topK !== undefined) body.top_k = p.topK;
      return JSON.stringify(body);
    };

    const chat = async (
      req: AiChatRequest,
      signal: AbortSignalLike,
      onEvent: (e: AiStreamEvent) => void,
    ): Promise<AiChatResult> => {
      let afterOutput = false;
      let secrets: string[] = [];
      try {
        const h = await headers();
        secrets = h.secrets;
        const limit = await answerLimit(req, signal);
        const http: AiHttpRequest = {
          providerId: config.id,
          method: "POST",
          url: `${base}/v1/messages`,
          headers: h.headers,
          body: buildBody(req, limit),
          ...withTimeouts(req),
        };
        const res = await sendChecked(deps.transport, http, signal, secrets, now());

        const emit = (e: AiStreamEvent): void => {
          if (isAborted(signal)) throw abortedError();
          onEvent(e);
        };
        let model = req.model;
        let text = "";
        let thinking = "";
        let stop: AiStopReason | null = null;
        let finished = false;
        let inputTokens = 0;
        let outputTokens = 0;
        let sawUsage = false;
        const withTools = (req.tools ?? []).length > 0;
        const blocks = new Map<number, OpenBlock>();

        for await (const ev of sseEvents(res.body, signal)) {
          const data = parseJson(ev.data);
          if (!isRecord(data)) continue;
          const type = asString(data.type) ?? ev.event;
          if (type === "message_start") {
            model = asString(dig(data, "message", "model")) ?? model;
            const u = dig(data, "message", "usage");
            inputTokens = asNumber(dig(u, "input_tokens")) ?? 0;
            outputTokens = asNumber(dig(u, "output_tokens")) ?? 0;
            sawUsage = u !== undefined;
            emit({ type: "start", model });
          } else if (type === "content_block_start") {
            const idx = asNumber(data.index);
            const cb = dig(data, "content_block");
            if (idx !== null && isRecord(cb)) blocks.set(idx, { block: { ...cb }, json: "" });
          } else if (type === "content_block_delta") {
            const d = dig(data, "delta");
            const dt = asString(dig(d, "type"));
            const idx = asNumber(data.index);
            const open = idx === null ? undefined : blocks.get(idx);
            if (dt === "text_delta") {
              const t = asString(dig(d, "text")) ?? "";
              if (open) open.block.text = (asString(open.block.text) ?? "") + t;
              if (t !== "") {
                text += t;
                afterOutput = true;
                emit({ type: "text", text: t });
              }
            } else if (dt === "thinking_delta") {
              const t = asString(dig(d, "thinking")) ?? "";
              if (open) open.block.thinking = (asString(open.block.thinking) ?? "") + t;
              if (t !== "") {
                thinking += t;
                emit({ type: "thinking", text: t });
              }
            } else if (dt === "signature_delta") {
              if (open)
                open.block.signature =
                  (asString(open.block.signature) ?? "") + (asString(dig(d, "signature")) ?? "");
            } else if (dt === "input_json_delta") {
              if (open) open.json += asString(dig(d, "partial_json")) ?? "";
            }
          } else if (type === "message_delta") {
            const r = asString(dig(data, "delta", "stop_reason"));
            if (r !== null) stop = stopReason(r);
            const u = dig(data, "usage");
            inputTokens = asNumber(dig(u, "input_tokens")) ?? inputTokens;
            outputTokens = asNumber(dig(u, "output_tokens")) ?? outputTokens;
            if (u !== undefined) sawUsage = true;
          } else if (type === "message_stop") {
            finished = true;
            break;
          } else if (type === "error") {
            throw streamError(data, secrets, afterOutput);
          }
        }
        if (!finished || stop === null) {
          throw new AiError("network", "The response ended early.", { afterOutput });
        }
        if (stop === "refusal") {
          throw new AiError("refusal", "The model declined this request.", { afterOutput });
        }
        const extra: Pick<AiChatResult, "toolCalls" | "replay"> = {};
        if (withTools) {
          const replay: unknown[] = [];
          const toolCalls: AiToolCall[] = [];
          for (const idx of [...blocks.keys()].sort((a, b) => a - b)) {
            const { block, json } = blocks.get(idx)!;
            const bt = asString(block.type);
            if (bt === "tool_use") {
              const input = parseToolInput(json);
              const id = asString(block.id) ?? `call_${toolCalls.length}`;
              const name = asString(block.name) ?? "";
              toolCalls.push({ id, name, input });
              replay.push({ type: "tool_use", id, name, input: input ?? {} });
            } else if (bt === "text") {
              // Empty text blocks are rejected when sent back.
              if ((asString(block.text) ?? "") !== "")
                replay.push({ type: "text", text: block.text });
            } else {
              replay.push(block); // thinking (with signature), redacted_thinking: unchanged
            }
          }
          extra.toolCalls = toolCalls;
          extra.replay = replay;
        }
        let usage: AiUsage | null = null;
        if (sawUsage) {
          usage = { inputTokens, outputTokens };
          emit({ type: "usage", usage });
        }
        emit({ type: "stop", reason: stop });
        return { model, text, thinking, stop, usage, ...extra };
      } catch (e) {
        if (isAborted(signal)) throw abortedError();
        throw asAiError(e, secrets, afterOutput);
      }
    };

    return { config, listModels, describeModel, chat };
  };
}
