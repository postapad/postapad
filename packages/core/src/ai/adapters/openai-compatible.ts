// OpenAI-compatible chat completions (OpenAI, OpenRouter, Ollama, LM Studio, llama.cpp, vLLM, ...) over the
// injected transport. Streaming only; `<think>` blocks and `reasoning_content` become thinking events.
import { AiError, redactSecrets } from "../errors";
import { withTimeouts } from "../context";
import type {
  AbortSignalLike,
  AiChatRequest,
  AiChatResult,
  AiHttpRequest,
  AiHttpResponse,
  AiMessage,
  AiModelInfo,
  AiModelParams,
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
import { createThinkSplitter } from "./think";

export interface OpenAiCompatibleOptions {
  /** Clock for `Retry-After` dates only (never for ordering). Default `Date.now`. */
  now?: () => number;
}

/** Request fields that some servers reject; a 400 naming one switches it off for the next attempt. */
interface Variant {
  streamOptions: boolean;
  maxCompletionTokens: boolean;
  /** Send `tool_choice: "none"` when asked; off after a server refused the field. */
  toolChoice: boolean;
}

const MAX_ATTEMPTS = 3;

function finishReason(raw: string): AiStopReason {
  if (raw === "stop") return "end";
  if (raw === "length") return "max-tokens";
  if (raw === "tool_calls" || raw === "function_call") return "tool-use";
  return "other";
}

/** Chat-completions messages for one of ours: tool results become `tool` messages, calls `tool_calls`. */
function wireMessages(m: AiMessage): Record<string, unknown>[] {
  if (m.role === "assistant") {
    const calls = m.toolCalls ?? [];
    if (calls.length === 0) return [{ role: "assistant", content: m.content }];
    return [
      {
        role: "assistant",
        content: m.content === "" ? null : m.content,
        tool_calls: calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
        })),
      },
    ];
  }
  const results = m.toolResults ?? [];
  const out: Record<string, unknown>[] = results.map((r) => ({
    role: "tool",
    tool_call_id: r.callId,
    content: r.isError ? `Error: ${r.content}` : r.content,
  }));
  if (m.content !== "" || results.length === 0) out.push({ role: "user", content: m.content });
  return out;
}

/** Wire names of the model parameters this kind sends (`top_k` and `min_p` are llama.cpp/vLLM/LM Studio extras). */
const OPENAI_PARAM_NAMES = {
  temperature: "temperature",
  topP: "top_p",
  seed: "seed",
  presencePenalty: "presence_penalty",
  frequencyPenalty: "frequency_penalty",
  topK: "top_k",
  minP: "min_p",
  effort: "reasoning_effort",
} as const satisfies Partial<Record<keyof AiModelParams, string>>;

/** The body fields for the parameters set in a profile; unset ones are left to the server. */
export function openAiParamFields(p: AiModelParams): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(OPENAI_PARAM_NAMES) as (keyof typeof OPENAI_PARAM_NAMES)[]) {
    const v = p[k];
    if (v !== undefined) out[OPENAI_PARAM_NAMES[k]] = v;
  }
  return out;
}

/** A streamed tool call, by its `index`. */
interface OpenCall {
  id: string | null;
  name: string;
  args: string;
}

/** The next request shape to try after a 400 that blames an optional field, or null. */
function adjust(v: Variant, err: AiError): Variant | null {
  if (err.status !== 400) return null;
  const m = err.message;
  if (v.streamOptions && /stream_options|include_usage/i.test(m))
    return { ...v, streamOptions: false };
  if (!v.maxCompletionTokens && /max_completion_tokens/i.test(m))
    return { ...v, maxCompletionTokens: true };
  if (v.maxCompletionTokens && /max_tokens/i.test(m)) return { ...v, maxCompletionTokens: false };
  if (v.toolChoice && /tool_choice/i.test(m)) return { ...v, toolChoice: false };
  return null;
}

export function createOpenAiCompatibleProvider(
  options: OpenAiCompatibleOptions = {},
): AiProviderFactory {
  const now = options.now ?? ((): number => Date.now());

  return (config: AiProviderConfig, deps: AiProviderDeps): AiProvider => {
    const base = trimBase(config.baseUrl);
    // Learned per provider instance: skip fields the server refused earlier.
    let variant: Variant = { streamOptions: true, maxCompletionTokens: false, toolChoice: true };

    const headers = async (): Promise<{ headers: Record<string, string>; secrets: string[] }> => {
      const key = await deps.keys.forRequest(config.id);
      const h: Record<string, string> = { "content-type": "application/json" };
      if (key !== null && key !== "") h.authorization = `Bearer ${key}`;
      return { headers: h, secrets: key === null ? [] : [key] };
    };

    const listModels = async (signal: AbortSignalLike): Promise<AiModelInfo[]> => {
      const { headers: h, secrets } = await headers();
      const req: AiHttpRequest = {
        providerId: config.id,
        method: "GET",
        url: `${base}/models`,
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
      const list = Array.isArray(json) ? (json as unknown[]) : dig(json, "data");
      if (!Array.isArray(list)) throw new AiError("bad-response", "Unreadable model list.");
      const out: AiModelInfo[] = [];
      for (const m of list as unknown[]) {
        if (!isRecord(m)) continue;
        const id = asString(m.id);
        if (id === null) continue;
        // OpenRouter lists `context_length`, vLLM `max_model_len`.
        const ctx = asNumber(m.context_length) ?? asNumber(m.max_model_len);
        out.push({
          id,
          name: asString(m.name),
          ...(ctx !== null && ctx > 0 ? { contextLength: ctx } : {}),
        });
      }
      return out;
    };

    const buildBody = (req: AiChatRequest, v: Variant): string => {
      const messages: Record<string, unknown>[] = [];
      if (req.system !== null && req.system !== "") {
        messages.push({ role: "system", content: req.system });
      }
      for (const m of req.messages) messages.push(...wireMessages(m));
      const body: Record<string, unknown> = { model: req.model, messages, stream: true };
      if (req.maxTokens !== null)
        body[v.maxCompletionTokens ? "max_completion_tokens" : "max_tokens"] = req.maxTokens;
      if (v.streamOptions) body.stream_options = { include_usage: true };
      if (req.stopSequences.length > 0) body.stop = req.stopSequences.slice(0, 4);
      Object.assign(body, openAiParamFields(req.params ?? {}));
      const tools = req.tools ?? [];
      if (tools.length > 0) {
        body.tools = tools.map((t) => ({
          type: "function",
          function: { name: t.name, description: t.description, parameters: t.inputSchema },
        }));
        if (req.toolChoice === "none" && v.toolChoice) body.tool_choice = "none";
      }
      return JSON.stringify(body);
    };

    const open = async (
      req: AiChatRequest,
      signal: AbortSignalLike,
      secrets: readonly string[],
      hdr: Record<string, string>,
    ): Promise<AiHttpResponse> => {
      for (let attempt = 1; ; attempt++) {
        const http: AiHttpRequest = {
          providerId: config.id,
          method: "POST",
          url: `${base}/chat/completions`,
          headers: { ...hdr, accept: "text/event-stream" },
          body: buildBody(req, variant),
          ...withTimeouts(req),
        };
        try {
          return await sendChecked(deps.transport, http, signal, secrets, now());
        } catch (e) {
          const next = e instanceof AiError && attempt < MAX_ATTEMPTS ? adjust(variant, e) : null;
          if (next === null) throw e;
          variant = next;
        }
      }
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
        const res = await open(req, signal, secrets, h.headers);

        const emit = (e: AiStreamEvent): void => {
          if (isAborted(signal)) throw abortedError();
          onEvent(e);
        };
        const splitter = createThinkSplitter();
        let model = req.model;
        let text = "";
        let thinking = "";
        let started = false;
        let finish: AiStopReason | null = null;
        let done = false;
        let usage: AiUsage | null = null;
        const withTools = (req.tools ?? []).length > 0;
        const calls = new Map<number, OpenCall>();

        const out = (parts: { type: "text" | "thinking"; text: string }[]): void => {
          for (const p of parts) {
            if (p.type === "text") {
              text += p.text;
              afterOutput = true;
              emit({ type: "text", text: p.text });
            } else {
              thinking += p.text;
              emit({ type: "thinking", text: p.text });
            }
          }
        };

        for await (const ev of sseEvents(res.body, signal)) {
          const raw = ev.data.trim();
          if (raw === "[DONE]") {
            done = true;
            break;
          }
          const data = parseJson(raw);
          if (!isRecord(data)) continue; // keep-alive noise or a malformed line
          if (data.error !== undefined) {
            const m =
              asString(dig(data, "error", "message")) ?? asString(data.error) ?? "Provider error";
            throw new AiError("http", redactSecrets(m, secrets).slice(0, 500), { afterOutput });
          }
          if (!started) {
            started = true;
            model = asString(data.model) ?? model;
            emit({ type: "start", model });
          }
          const u = dig(data, "usage");
          if (isRecord(u)) {
            usage = {
              inputTokens: asNumber(u.prompt_tokens) ?? 0,
              outputTokens: asNumber(u.completion_tokens) ?? 0,
            };
          }
          const choices = dig(data, "choices");
          const choice: unknown = Array.isArray(choices) ? (choices as unknown[])[0] : undefined;
          const delta = dig(choice, "delta");
          const reasoning =
            asString(dig(delta, "reasoning_content")) ?? asString(dig(delta, "reasoning")) ?? "";
          if (reasoning !== "") out([{ type: "thinking", text: reasoning }]);
          const content = asString(dig(delta, "content")) ?? "";
          if (content !== "") out(splitter.push(content));
          const tcs = dig(delta, "tool_calls");
          if (Array.isArray(tcs)) {
            for (const tc of tcs as unknown[]) {
              // Servers that send whole calls (e.g. Ollama) may leave out `index`: each is a new call then.
              const idx = asNumber(dig(tc, "index")) ?? calls.size;
              let call = calls.get(idx);
              if (!call) {
                call = { id: null, name: "", args: "" };
                calls.set(idx, call);
              }
              call.id = asString(dig(tc, "id")) ?? call.id;
              call.name += asString(dig(tc, "function", "name")) ?? "";
              const args: unknown = dig(tc, "function", "arguments");
              // Some servers send the arguments as an object instead of a JSON string.
              call.args += isRecord(args) ? JSON.stringify(args) : (asString(args) ?? "");
            }
          }
          const fr = asString(dig(choice, "finish_reason"));
          if (fr !== null) {
            if (fr === "content_filter") {
              throw new AiError("refusal", "The model declined this request.", { afterOutput });
            }
            finish = finishReason(fr);
          }
        }
        out(splitter.flush());
        if (!started || (!done && finish === null)) {
          throw new AiError("network", "The response ended early.", { afterOutput });
        }
        if (usage !== null) emit({ type: "usage", usage });
        const extra: Pick<AiChatResult, "toolCalls" | "replay"> = {};
        let stop = finish ?? "end";
        if (withTools) {
          const toolCalls: AiToolCall[] = [];
          for (const idx of [...calls.keys()].sort((a, b) => a - b)) {
            const c = calls.get(idx)!;
            const parsed = c.args.trim() === "" ? {} : parseJson(c.args);
            toolCalls.push({
              id: c.id ?? `call_${toolCalls.length}`,
              name: c.name,
              input: isRecord(parsed) ? parsed : null,
            });
          }
          extra.toolCalls = toolCalls;
          // Some servers finish with "stop" although they called tools.
          if (toolCalls.length > 0 && stop !== "max-tokens") stop = "tool-use";
        }
        emit({ type: "stop", reason: stop });
        return { model, text, thinking, stop, usage, ...extra };
      } catch (e) {
        if (isAborted(signal)) throw abortedError();
        throw asAiError(e, secrets, afterOutput);
      }
    };

    return { config, listModels, chat };
  };
}
