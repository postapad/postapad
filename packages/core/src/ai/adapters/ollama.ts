// Ollama's native API over the injected transport: `/api/chat` (NDJSON streaming, every model option, context
// length, keep-alive, thinking levels), `/api/tags` for the model list and `/api/show` for a model's limits and
// defaults. The OpenAI-compatible `/v1` endpoint of Ollama ignores options such as `num_ctx`, hence this adapter.
import { autoNumCtx, estimateTokens, requestTimeouts } from "../context";
import { AiError, isAiError, redactSecrets } from "../errors";
import type {
  AbortSignalLike,
  AiChatRequest,
  AiChatResult,
  AiHttpRequest,
  AiHttpResponse,
  AiMessage,
  AiModelDetails,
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
  asAiError,
  asNumber,
  asString,
  dig,
  isAborted,
  isRecord,
  parseJson,
  readChunks,
  sendChecked,
  trimBase,
} from "./sse";
import { createThinkSplitter } from "./think";

export interface OllamaOptions {
  /** Clock for `Retry-After` dates only (never for ordering). Default `Date.now`. */
  now?: () => number;
}

/** Model parameters that go into Ollama's `options` object, with their wire names. */
export const OLLAMA_OPTION_NAMES = {
  temperature: "temperature",
  topP: "top_p",
  topK: "top_k",
  minP: "min_p",
  seed: "seed",
  presencePenalty: "presence_penalty",
  frequencyPenalty: "frequency_penalty",
  repeatPenalty: "repeat_penalty",
  repeatLastN: "repeat_last_n",
  contextLength: "num_ctx",
  numKeep: "num_keep",
  numBatch: "num_batch",
  numGpu: "num_gpu",
  mainGpu: "main_gpu",
  numThread: "num_thread",
  useMmap: "use_mmap",
  draftNumPredict: "draft_num_predict",
} as const satisfies Partial<Record<keyof AiModelParams, string>>;

type OptionKey = keyof typeof OLLAMA_OPTION_NAMES;

/** `think` as Ollama takes it: `on`/`off` become booleans, a level name stays a string. */
export function ollamaThink(v: string): boolean | string {
  if (v === "on") return true;
  if (v === "off") return false;
  return v;
}

/** `keep_alive` as Ollama takes it: a bare number is seconds (`-1` = stay loaded), anything else a duration. */
export function ollamaKeepAlive(v: string): number | string {
  return /^-?\d+$/.test(v) ? Number(v) : v;
}

/**
 * The `options` object and the request-level fields for a request. `numCtx` is the context window the app chose
 * when the profile sets none. Without the user's own choice `truncate` is off: an input longer than the window
 * fails with the sizes instead of being cut silently by the server.
 */
export function ollamaRequestFields(
  req: AiChatRequest,
  numCtx: number | null = null,
): Record<string, unknown> {
  const p: AiModelParams = req.params ?? {};
  const options: Record<string, unknown> = {};
  if (req.maxTokens !== null) options.num_predict = req.maxTokens;
  for (const k of Object.keys(OLLAMA_OPTION_NAMES) as OptionKey[]) {
    const v = p[k];
    if (v !== undefined) options[OLLAMA_OPTION_NAMES[k]] = v;
  }
  if (p.contextLength === undefined && numCtx !== null) options.num_ctx = numCtx;
  if (req.stopSequences.length > 0) options.stop = req.stopSequences;
  const out: Record<string, unknown> = { options };
  if (p.think !== undefined) out.think = ollamaThink(p.think);
  if (p.keepAlive !== undefined) out.keep_alive = ollamaKeepAlive(p.keepAlive);
  out.truncate = p.truncate ?? false;
  if (p.shift !== undefined) out.shift = p.shift;
  return out;
}

/** "request (4043 tokens) exceeds the available context size (2048 tokens)": the two sizes, or null. */
export function contextOverflow(message: string): { input: number; context: number } | null {
  const m = /\((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/.exec(message);
  return m ? { input: Number(m[1]), context: Number(m[2]) } : null;
}

/** Estimated prompt tokens of a chat body (messages and tool definitions). */
function promptTokens(messages: readonly Record<string, unknown>[], tools: unknown): number {
  let n = 0;
  for (const m of messages) {
    n += 8 + estimateTokens(typeof m.content === "string" ? m.content : "");
    if (m.tool_calls !== undefined) n += estimateTokens(JSON.stringify(m.tool_calls));
  }
  if (tools !== undefined) n += estimateTokens(JSON.stringify(tools));
  return n;
}

/** Ollama chat messages for ours: tool results become `tool` messages naming the tool they answer. */
function wireMessages(messages: readonly AiMessage[]): Record<string, unknown>[] {
  const names = new Map<string, string>();
  const out: Record<string, unknown>[] = [];
  for (const m of messages) {
    if (m.role === "assistant") {
      const calls = m.toolCalls ?? [];
      for (const c of calls) names.set(c.id, c.name);
      out.push(
        calls.length === 0
          ? { role: "assistant", content: m.content }
          : {
              role: "assistant",
              content: m.content,
              tool_calls: calls.map((c) => ({
                id: c.id,
                function: { name: c.name, arguments: c.input ?? {} },
              })),
            },
      );
      continue;
    }
    const results = m.toolResults ?? [];
    for (const r of results) {
      out.push({
        role: "tool",
        content: r.isError ? `Error: ${r.content}` : r.content,
        tool_call_id: r.callId,
        ...(names.has(r.callId) ? { tool_name: names.get(r.callId) } : {}),
      });
    }
    if (m.content !== "" || results.length === 0) out.push({ role: "user", content: m.content });
  }
  return out;
}

/** Tool arguments: an object (Ollama's shape), a JSON string (some proxies) or nothing; null when unreadable. */
function toolInput(args: unknown): Record<string, unknown> | null {
  if (args === undefined) return {};
  if (isRecord(args)) return args;
  if (typeof args !== "string") return null;
  const v = args.trim() === "" ? {} : parseJson(args);
  return isRecord(v) ? v : null;
}

function doneReason(raw: string | null): AiStopReason {
  if (raw === null || raw === "stop") return "end";
  if (raw === "length") return "max-tokens";
  return "other";
}

/** Newline-delimited JSON objects of a body, in order; blank and unparsable lines are skipped. */
async function* ndjson(body: AsyncIterable<string>, signal: AbortSignalLike): AsyncGenerator {
  let buf = "";
  for await (const chunk of readChunks(body, signal)) {
    buf += chunk;
    let i = buf.indexOf("\n");
    while (i >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line !== "") {
        const v = parseJson(line);
        if (v !== undefined) yield v;
      }
      i = buf.indexOf("\n");
    }
  }
  const last = buf.trim();
  if (last !== "") {
    const v = parseJson(last);
    if (v !== undefined) yield v;
  }
}

/** Modelfile parameter names (as `/api/show` lists them) to ours. */
const SHOW_PARAM_KEYS: Readonly<Record<string, keyof AiModelParams>> = {
  ...Object.fromEntries(
    (Object.entries(OLLAMA_OPTION_NAMES) as [OptionKey, string][]).map(([k, v]) => [v, k]),
  ),
  num_predict: "maxOutputTokens",
};

/**
 * The model's own defaults from the `parameters` text of `/api/show` (`name value` lines; `stop` may repeat and
 * is quoted). Unknown names and unreadable values are skipped.
 */
export function parseShowParameters(text: string): AiModelParams {
  const out: Record<string, unknown> = {};
  const stop: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*([a-z_]+)\s+(.+?)\s*$/.exec(raw);
    if (!m) continue;
    const name = m[1]!;
    let value = m[2]!;
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"'))
      value = value.slice(1, -1);
    if (name === "stop") {
      if (value !== "") stop.push(value);
      continue;
    }
    const key = Object.hasOwn(SHOW_PARAM_KEYS, name) ? SHOW_PARAM_KEYS[name] : undefined;
    if (key === undefined) continue;
    if (key === "useMmap") {
      if (value === "true" || value === "false") out[key] = value === "true";
      continue;
    }
    const n = Number(value);
    if (value !== "" && Number.isFinite(n)) out[key] = n;
  }
  if (stop.length > 0) out.stop = stop;
  return out;
}

/** `thinking.values` of `/api/show` (`false`, `"low"`, ...) as our `think` values. */
function thinkValue(v: unknown): string | null {
  if (v === true) return "on";
  if (v === false) return "off";
  return typeof v === "string" && v !== "" ? v : null;
}

/** Reads `/api/show` output into model details. */
export function parseShow(model: string, json: unknown): AiModelDetails {
  const info = dig(json, "model_info");
  let contextLength: number | null = null;
  if (isRecord(info)) {
    const arch = asString(info["general.architecture"]);
    const direct = arch === null ? null : asNumber(info[`${arch}.context_length`]);
    contextLength = direct;
    if (contextLength === null) {
      for (const [k, v] of Object.entries(info)) {
        if (k.endsWith(".context_length") && asNumber(v) !== null) {
          contextLength = asNumber(v);
          break;
        }
      }
    }
  }
  const caps = dig(json, "capabilities");
  const capabilities = Array.isArray(caps)
    ? (caps as unknown[]).filter((c): c is string => typeof c === "string")
    : [];
  let thinkValues: string[] | null = null;
  let thinkDefault: string | null = null;
  const values = dig(json, "thinking", "values");
  if (Array.isArray(values)) {
    const set = new Set<string>(["on"]);
    for (const v of values as unknown[]) {
      const t = thinkValue(v);
      if (t !== null) set.add(t);
    }
    thinkValues = [...set];
    thinkDefault = thinkValue(dig(json, "thinking", "default"));
  } else if (capabilities.includes("thinking")) {
    thinkValues = ["on", "off"];
  }
  return {
    id: model,
    contextLength,
    maxOutputTokens: null,
    defaults: parseShowParameters(asString(dig(json, "parameters")) ?? ""),
    thinkValues,
    thinkDefault,
    capabilities,
  };
}

export function createOllamaProvider(options: OllamaOptions = {}): AiProviderFactory {
  const now = options.now ?? ((): number => Date.now());

  return (config: AiProviderConfig, deps: AiProviderDeps): AiProvider => {
    const base = trimBase(config.baseUrl);

    // Ollama needs no key; one is sent when set (a proxy in front of the server may ask for it).
    const headers = async (): Promise<{ headers: Record<string, string>; secrets: string[] }> => {
      const key = await deps.keys.forRequest(config.id);
      const h: Record<string, string> = { "content-type": "application/json" };
      if (key !== null && key !== "") h.authorization = `Bearer ${key}`;
      return { headers: h, secrets: key === null ? [] : [key] };
    };

    const call = async (
      method: "GET" | "POST",
      path: string,
      body: unknown,
      signal: AbortSignalLike,
    ): Promise<unknown> => {
      const { headers: h, secrets } = await headers();
      const req: AiHttpRequest = {
        providerId: config.id,
        method,
        url: `${base}${path}`,
        headers: h,
        body: body === null ? null : JSON.stringify(body),
        // Lookups answer at once; a server that does not is not waited on for long.
        timeouts: { firstByteMs: 30_000, idleMs: 30_000 },
      };
      const res = await sendChecked(deps.transport, req, signal, secrets, now());
      let text = "";
      try {
        for await (const c of readChunks(res.body, signal)) text += c;
      } catch (e) {
        throw isAborted(signal) ? abortedError() : asAiError(e, secrets, false);
      }
      return parseJson(text);
    };

    const listModels = async (signal: AbortSignalLike): Promise<AiModelInfo[]> => {
      const json = await call("GET", "/api/tags", null, signal);
      const list = dig(json, "models");
      if (!Array.isArray(list)) throw new AiError("bad-response", "Unreadable model list.");
      const out: AiModelInfo[] = [];
      for (const m of list as unknown[]) {
        const id = asString(dig(m, "name")) ?? asString(dig(m, "model"));
        if (id === null) continue;
        const ctx = asNumber(dig(m, "details", "context_length"));
        out.push({ id, name: null, ...(ctx !== null && ctx > 0 ? { contextLength: ctx } : {}) });
      }
      return out;
    };

    const describeModel = async (
      model: string,
      signal: AbortSignalLike,
    ): Promise<AiModelDetails> => {
      const json = await call("POST", "/api/show", { model }, signal);
      if (!isRecord(json)) throw new AiError("bad-response", "Unreadable model details.");
      return parseShow(model, json);
    };

    /** The model's own context length from `/api/show`, asked once per model (null when it can't be known). */
    const modelContext = new Map<string, number | null>();
    const contextOf = async (model: string, signal: AbortSignalLike): Promise<number | null> => {
      if (!modelContext.has(model)) {
        try {
          modelContext.set(model, (await describeModel(model, signal)).contextLength);
        } catch (e) {
          if (isAborted(signal)) throw abortedError();
          if (isAiError(e) && e.kind === "auth") throw e;
          modelContext.set(model, null);
        }
      }
      return modelContext.get(model) ?? null;
    };

    /** The window the model is loaded with now (`/api/ps`), or null when it is not loaded or can't be asked. */
    const loadedContext = async (
      model: string,
      signal: AbortSignalLike,
    ): Promise<number | null> => {
      try {
        const list = dig(await call("GET", "/api/ps", null, signal), "models");
        if (!Array.isArray(list)) return null;
        for (const m of list as unknown[]) {
          if ((asString(dig(m, "name")) ?? asString(dig(m, "model"))) === model) {
            return asNumber(dig(m, "context_length"));
          }
        }
        return null;
      } catch {
        if (isAborted(signal)) throw abortedError();
        return null;
      }
    };

    const buildBody = async (
      req: AiChatRequest,
      signal: AbortSignalLike,
    ): Promise<{ body: string; numCtx: number | null; promptTokens: number }> => {
      const messages: Record<string, unknown>[] = [];
      if (req.system !== null && req.system !== "") {
        messages.push({ role: "system", content: req.system });
      }
      messages.push(...wireMessages(req.messages));
      const toolList = req.tools ?? [];
      const tools =
        toolList.length > 0
          ? toolList.map((t) => ({
              type: "function",
              function: { name: t.name, description: t.description, parameters: t.inputSchema },
            }))
          : undefined;
      const p = req.params ?? {};
      const estimate = promptTokens(messages, tools);
      // No context length set: size the window to what this request (or the planned conversation) needs, so the
      // server's own default (often small) never cuts the input.
      const numCtx =
        p.contextLength !== undefined
          ? null
          : autoNumCtx(
              estimate,
              p,
              await contextOf(req.model, signal),
              await loadedContext(req.model, signal),
              req.contextHint ?? 0,
            );
      const body: Record<string, unknown> = {
        model: req.model,
        messages,
        stream: true,
        ...ollamaRequestFields(req, numCtx),
      };
      if (tools) body.tools = tools;
      return { body: JSON.stringify(body), numCtx, promptTokens: estimate };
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
        const built = await buildBody(req, signal);
        const timeouts = requestTimeouts(req.params ?? {});
        const http: AiHttpRequest = {
          providerId: config.id,
          method: "POST",
          url: `${base}/api/chat`,
          headers: { ...h.headers, accept: "application/x-ndjson" },
          body: built.body,
          ...(timeouts ? { timeouts } : {}),
        };
        const res: AiHttpResponse = await sendChecked(deps.transport, http, signal, secrets, now());

        const emit = (e: AiStreamEvent): void => {
          if (isAborted(signal)) throw abortedError();
          onEvent(e);
        };
        const splitter = createThinkSplitter();
        let model = req.model;
        let text = "";
        let thinking = "";
        let started = false;
        let done = false;
        let reason: string | null = null;
        let usage: AiUsage | null = null;
        const withTools = (req.tools ?? []).length > 0;
        const calls: AiToolCall[] = [];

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

        for await (const data of ndjson(res.body, signal)) {
          if (!isRecord(data)) continue;
          if (data.error !== undefined) {
            const m = asString(data.error) ?? asString(dig(data, "error", "message")) ?? "";
            throw new AiError(
              "http",
              redactSecrets(m === "" ? "Provider error" : m, secrets).slice(0, 500),
              { afterOutput },
            );
          }
          if (!started) {
            started = true;
            model = asString(data.model) ?? model;
            emit({ type: "start", model });
          }
          const think = asString(dig(data, "message", "thinking")) ?? "";
          if (think !== "") out([{ type: "thinking", text: think }]);
          const content = asString(dig(data, "message", "content")) ?? "";
          if (content !== "") out(splitter.push(content));
          const tcs = dig(data, "message", "tool_calls");
          if (Array.isArray(tcs)) {
            for (const tc of tcs as unknown[]) {
              const name = asString(dig(tc, "function", "name")) ?? "";
              const args: unknown = dig(tc, "function", "arguments");
              calls.push({
                id: asString(dig(tc, "id")) ?? `call_${String(calls.length)}`,
                name,
                input: toolInput(args),
              });
            }
          }
          if (data.done === true) {
            done = true;
            reason = asString(data.done_reason);
            const pin = asNumber(data.prompt_eval_count);
            const pout = asNumber(data.eval_count);
            if (pin !== null || pout !== null)
              usage = { inputTokens: pin ?? 0, outputTokens: pout ?? 0 };
            break;
          }
        }
        out(splitter.flush());
        if (!started || !done) {
          throw new AiError("network", "The response ended early.", { afterOutput });
        }
        if (usage !== null) emit({ type: "usage", usage });
        let stop = doneReason(reason);
        const extra: Pick<AiChatResult, "toolCalls" | "contextLength" | "inputCut"> = {};
        const window = req.params?.contextLength ?? built.numCtx;
        if (built.numCtx !== null) extra.contextLength = built.numCtx;
        // With the server's truncation turned on, an input that did not fit is cut silently: the server then reads
        // far fewer tokens than were sent and stops at the window.
        if (
          req.params?.truncate === true &&
          window !== null &&
          usage !== null &&
          reason === "length" &&
          usage.inputTokens < built.promptTokens * 0.6
        ) {
          extra.inputCut = { promptTokens: usage.inputTokens, contextLength: window };
        }
        if (withTools) {
          extra.toolCalls = calls;
          // Ollama finishes with "stop" when it called tools.
          if (calls.length > 0 && stop !== "max-tokens") stop = "tool-use";
        }
        emit({ type: "stop", reason: stop });
        return { model, text, thinking, stop, usage, ...extra };
      } catch (e) {
        if (isAborted(signal)) throw abortedError();
        const err = asAiError(e, secrets, afterOutput);
        const sizes = contextOverflow(err.message);
        if (sizes) {
          throw new AiError("context-length", err.message, { status: err.status, tokens: sizes });
        }
        throw err;
      }
    };

    return { config, listModels, describeModel, chat };
  };
}
