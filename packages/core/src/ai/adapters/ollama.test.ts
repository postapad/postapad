import { describe, expect, it } from "vitest";
import { AiError } from "../errors";
import type {
  AiChatRequest,
  AiHttpRequest,
  AiHttpTransport,
  AiKeyStore,
  AiProviderConfig,
  AiStreamEvent,
} from "../types";
import { createFakeTransport, type FakeResponse } from "./fake-transport";
import {
  contextOverflow,
  createOllamaProvider,
  ollamaKeepAlive,
  ollamaThink,
  parseShow,
  parseShowParameters,
} from "./ollama";

const config: AiProviderConfig = {
  id: "spark",
  name: "Spark",
  kind: "ollama",
  preset: "ollama",
  baseUrl: "http://spark:11434/",
  model: "qwen4:latest",
  rememberKey: false,
};
const keys = (key: string | null): AiKeyStore => ({
  has: () => Promise.resolve(key !== null),
  set: () => Promise.resolve(),
  remove: () => Promise.resolve(),
  forRequest: () => Promise.resolve(key),
});
const req: AiChatRequest = {
  model: "qwen4:latest",
  system: "sys",
  messages: [{ role: "user", content: "hi" }],
  maxTokens: 500,
  effort: null,
  stopSequences: [],
};
const line = (v: unknown): string => `${JSON.stringify(v)}\n`;
const msg = (content: string, extra: object = {}) =>
  line({
    model: "qwen4:latest",
    created_at: "2026-12-07T10:00:00Z",
    message: { role: "assistant", content, ...extra },
    done: false,
  });
const done = (reason = "stop") =>
  line({
    model: "qwen4:latest",
    message: { role: "assistant", content: "" },
    done: true,
    done_reason: reason,
    prompt_eval_count: 12,
    eval_count: 5,
  });

interface Facts {
  /** The model's own context from `/api/show` (null: the lookup fails). */
  context?: number | null;
  /** The context the model is loaded with in `/api/ps` (null: not loaded). */
  loaded?: number | null;
}

/**
 * `script` answers the chat requests (recorded in `t.requests`); the context lookups the adapter makes before a chat
 * (`/api/show`, `/api/ps`) are answered from `facts` and recorded in `lookups`. With `facts` null every request goes
 * to the script.
 */
function setup(script: FakeResponse[], key: string | null = null, facts: Facts | null = {}) {
  const t = createFakeTransport(script);
  const lookups: AiHttpRequest[] = [];
  const context = facts?.context === undefined ? 40_960 : facts.context;
  const loaded = facts?.loaded ?? null;
  const transport: AiHttpTransport = (r, signal) => {
    if (facts !== null && r.url.endsWith("/api/show")) {
      lookups.push(r);
      if (context === null) return Promise.reject(new Error("refused"));
      const show = { model_info: { "general.architecture": "q", "q.context_length": context } };
      return createFakeTransport([{ chunks: [JSON.stringify(show)] }]).transport(r, signal);
    }
    if (facts !== null && r.url.endsWith("/api/ps")) {
      lookups.push(r);
      const models =
        loaded === null
          ? []
          : [{ name: "qwen4:latest", model: "qwen4:latest", context_length: loaded }];
      return createFakeTransport([{ chunks: [JSON.stringify({ models })] }]).transport(r, signal);
    }
    return t.transport(r, signal);
  };
  const provider = createOllamaProvider({ now: () => 0 })(config, {
    transport,
    keys: keys(key),
  });
  const events: AiStreamEvent[] = [];
  const chat = (r: AiChatRequest = req) =>
    provider.chat(r, new AbortController().signal, (e) => events.push(e));
  return { t, lookups, provider, events, chat };
}

const body = (t: ReturnType<typeof createFakeTransport>, n = 0): Record<string, unknown> =>
  JSON.parse(t.requests[n]!.body!) as Record<string, unknown>;

describe("ollama adapter", () => {
  it("streams thinking and text over /api/chat and reports usage", async () => {
    const { t, events, chat } = setup([
      // A line split across chunks and two lines in one chunk.
      {
        chunks: [
          msg("", { thinking: "Let me" }).slice(0, 20),
          msg("", { thinking: "Let me" }).slice(20) + msg("Hel"),
          msg("lo"),
          done(),
        ],
      },
    ]);
    const res = await chat();
    expect(res).toEqual({
      model: "qwen4:latest",
      text: "Hello",
      thinking: "Let me",
      stop: "end",
      usage: { inputTokens: 12, outputTokens: 5 },
      contextLength: 24_576,
    });
    expect(events.map((e) => e.type)).toEqual([
      "start",
      "thinking",
      "text",
      "text",
      "usage",
      "stop",
    ]);
    const r = t.requests[0]!;
    expect(r.url).toBe("http://spark:11434/api/chat");
    expect(r.method).toBe("POST");
    expect(r.headers.authorization).toBeUndefined();
    expect(body(t)).toEqual({
      model: "qwen4:latest",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
      stream: true,
      // No context length set: room for the prompt and the answer, rounded up to a multiple of 8192.
      options: { num_predict: 500, num_ctx: 24_576 },
      truncate: false,
    });
  });

  it("sends every profile parameter under its Ollama name", async () => {
    const { t, chat } = setup([{ chunks: [msg("ok"), done()] }]);
    await chat({
      ...req,
      stopSequences: ["###"],
      params: {
        temperature: 0.2,
        topP: 0.9,
        topK: 20,
        minP: 0.05,
        seed: 42,
        presencePenalty: 0.5,
        frequencyPenalty: 0.1,
        repeatPenalty: 1.1,
        repeatLastN: 64,
        contextLength: 32768,
        numKeep: 4,
        numBatch: 512,
        numGpu: 99,
        mainGpu: 0,
        numThread: 8,
        useMmap: false,
        draftNumPredict: 4,
        maxOutputTokens: 500,
        stop: ["###"],
        think: "low",
        keepAlive: "30m",
        truncate: true,
        shift: false,
      },
    });
    const b = body(t);
    expect(b.options).toEqual({
      num_predict: 500,
      temperature: 0.2,
      top_p: 0.9,
      top_k: 20,
      min_p: 0.05,
      seed: 42,
      presence_penalty: 0.5,
      frequency_penalty: 0.1,
      repeat_penalty: 1.1,
      repeat_last_n: 64,
      num_ctx: 32768,
      num_keep: 4,
      num_batch: 512,
      num_gpu: 99,
      main_gpu: 0,
      num_thread: 8,
      use_mmap: false,
      draft_num_predict: 4,
      stop: ["###"],
    });
    expect(b.think).toBe("low");
    expect(b.keep_alive).toBe("30m");
    expect(b.truncate).toBe(true);
    expect(b.shift).toBe(false);
  });

  it("maps think and keep-alive values", () => {
    expect(ollamaThink("on")).toBe(true);
    expect(ollamaThink("off")).toBe(false);
    expect(ollamaThink("high")).toBe("high");
    expect(ollamaKeepAlive("-1")).toBe(-1);
    expect(ollamaKeepAlive("0")).toBe(0);
    expect(ollamaKeepAlive("300")).toBe(300);
    expect(ollamaKeepAlive("5m")).toBe("5m");
  });

  it("splits <think> blocks written into the content", async () => {
    const { chat } = setup([{ chunks: [msg("<think>hm</think>An"), msg("swer"), done()] }]);
    const res = await chat();
    expect(res.text).toBe("Answer");
    expect(res.thinking).toBe("hm");
  });

  it("reads tool calls and sends results back as tool messages", async () => {
    const { t, provider } = setup([
      {
        chunks: [
          msg("", {
            tool_calls: [
              { id: "call_a", function: { index: 0, name: "search_notes", arguments: { q: "x" } } },
              { function: { name: "read_note", arguments: '{"id":"N1"}' } },
            ],
          }),
          done(),
        ],
      },
      { chunks: [msg("Done"), done()] },
    ]);
    const tools = [{ name: "search_notes", description: "d", inputSchema: { type: "object" } }];
    const signal = new AbortController().signal;
    const first = await provider.chat({ ...req, tools }, signal, () => undefined);
    expect(first.stop).toBe("tool-use");
    expect(first.toolCalls).toEqual([
      { id: "call_a", name: "search_notes", input: { q: "x" } },
      { id: "call_1", name: "read_note", input: { id: "N1" } },
    ]);
    expect(body(t).tools).toEqual([
      {
        type: "function",
        function: { name: "search_notes", description: "d", parameters: { type: "object" } },
      },
    ]);
    await provider.chat(
      {
        ...req,
        tools,
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "", toolCalls: first.toolCalls! },
          {
            role: "user",
            content: "",
            toolResults: [
              { callId: "call_a", content: "hit", isError: false },
              { callId: "call_1", content: "missing", isError: true },
            ],
          },
        ],
      },
      signal,
      () => undefined,
    );
    expect(body(t, 1).messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "call_a", function: { name: "search_notes", arguments: { q: "x" } } },
          { id: "call_1", function: { name: "read_note", arguments: { id: "N1" } } },
        ],
      },
      { role: "tool", content: "hit", tool_call_id: "call_a", tool_name: "search_notes" },
      { role: "tool", content: "Error: missing", tool_call_id: "call_1", tool_name: "read_note" },
    ]);
  });

  it("maps done_reason length to max-tokens", async () => {
    const { chat } = setup([{ chunks: [msg("cut"), done("length")] }]);
    expect((await chat()).stop).toBe("max-tokens");
  });

  it("fails on an error line, an HTTP error, a missing model and an early end", async () => {
    const mid = setup([{ chunks: [msg("par"), line({ error: "out of memory" })] }]);
    const e1 = await mid.chat().catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(AiError);
    expect(e1).toMatchObject({ kind: "http", message: "out of memory", afterOutput: true });

    const missing = setup([{ status: 404, chunks: ['{"error":"model \'x\' not found"}'] }]);
    await expect(missing.chat()).rejects.toMatchObject({ kind: "not-found" });

    const early = setup([{ chunks: [msg("par")] }]);
    await expect(early.chat()).rejects.toMatchObject({ kind: "network", afterOutput: true });
  });

  it("sends a key when one is set", async () => {
    const { t, chat } = setup([{ chunks: [msg("ok"), done()] }], "proxy-key-123456");
    await chat();
    expect(t.requests[0]!.headers.authorization).toBe("Bearer proxy-key-123456");
  });

  it("lists models from /api/tags with their context length", async () => {
    const { t, provider } = setup([
      {
        chunks: [
          JSON.stringify({
            models: [
              { name: "qwen4:latest", details: { context_length: 1048576 } },
              { name: "small:1b", details: {} },
              { details: {} },
            ],
          }),
        ],
      },
    ]);
    const list = await provider.listModels(new AbortController().signal);
    expect(t.requests[0]!.url).toBe("http://spark:11434/api/tags");
    expect(list).toEqual([
      { id: "qwen4:latest", name: null, contextLength: 1048576 },
      { id: "small:1b", name: null },
    ]);
  });

  it("describes a model from /api/show", async () => {
    const show = {
      parameters:
        'presence_penalty               0\nrepeat_penalty                 1\ntemperature                    1\ntop_k                          20\ntop_p                          0.95\ndraft_num_predict              4\nmin_p                          0\nstop                           "<|im_end|>"\nstop                           "<|endoftext|>"\nmirostat                       0',
      model_info: {
        "general.architecture": "qwen4exp",
        "qwen4exp.context_length": 1048576,
        "general.sampling.temp": 1,
      },
      capabilities: ["completion", "vision", "tools", "thinking"],
      thinking: { values: [false, "low", "medium", "high", "xhigh", "max"], default: "high" },
    };
    const { t, provider } = setup([{ chunks: [JSON.stringify(show)] }], null, null);
    const d = await provider.describeModel!("qwen4:latest", new AbortController().signal);
    expect(t.requests[0]!.url).toBe("http://spark:11434/api/show");
    expect(JSON.parse(t.requests[0]!.body!)).toEqual({ model: "qwen4:latest" });
    expect(d).toEqual({
      id: "qwen4:latest",
      contextLength: 1048576,
      maxOutputTokens: null,
      defaults: {
        presencePenalty: 0,
        repeatPenalty: 1,
        temperature: 1,
        topK: 20,
        topP: 0.95,
        draftNumPredict: 4,
        minP: 0,
        stop: ["<|im_end|>", "<|endoftext|>"],
      },
      thinkValues: ["on", "off", "low", "medium", "high", "xhigh", "max"],
      thinkDefault: "high",
      capabilities: ["completion", "vision", "tools", "thinking"],
    });
  });

  it("reads show output without thinking levels or architecture", () => {
    const d = parseShow("m", {
      model_info: { "llama.context_length": 8192 },
      capabilities: ["completion", "thinking"],
    });
    expect(d.contextLength).toBe(8192);
    expect(d.thinkValues).toEqual(["on", "off"]);
    expect(d.thinkDefault).toBeNull();
    expect(parseShow("m", {}).thinkValues).toBeNull();
    expect(
      parseShowParameters("num_ctx 4096\nuse_mmap false\nnum_predict -1\ntemperature abc"),
    ).toEqual({
      contextLength: 4096,
      useMmap: false,
      maxOutputTokens: -1,
    });
  });
});

describe("ollama adapter: no default answer limit", () => {
  it("sends no num_predict unless the request sets a limit", async () => {
    const { t, chat } = setup([{ chunks: [msg("ok"), done()] }]);
    await chat({ ...req, maxTokens: null });
    const options = (body(t) as { options?: Record<string, unknown> }).options ?? {};
    expect(options).not.toHaveProperty("num_predict");
  });
});

describe("ollama adapter: context window", () => {
  const long = (tokens: number): AiChatRequest => ({
    ...req,
    maxTokens: null,
    // Hangul is estimated at 0.75 tokens a character.
    messages: [{ role: "user", content: "가".repeat(Math.ceil(tokens / 0.75)) }],
  });
  const numCtx = (t: ReturnType<typeof createFakeTransport>, n = 0): unknown =>
    (body(t, n).options as Record<string, unknown>).num_ctx;

  it("sizes num_ctx to the prompt and the answer, in steps of 8192, asking the model once", async () => {
    const { t, lookups, provider } = setup(
      [{ chunks: [msg("a"), done()] }, { chunks: [msg("b"), done()] }],
      null,
      { context: 262_144 },
    );
    const signal = new AbortController().signal;
    const res = await provider.chat(long(30_000), signal, () => undefined);
    // 30000 + about 20 tokens of chat overhead + 16384 for the answer -> 6 steps.
    expect(numCtx(t)).toBe(49_152);
    expect(res.contextLength).toBe(49_152);
    await provider.chat(long(100), signal, () => undefined);
    expect(numCtx(t, 1)).toBe(24_576);
    expect(lookups.filter((r) => r.url.endsWith("/api/show"))).toHaveLength(1);
    expect(lookups.filter((r) => r.url.endsWith("/api/ps"))).toHaveLength(2);
  });

  it("caps the automatic size by the provider's maximum and the model's own context", async () => {
    const capped = setup([{ chunks: [msg("a"), done()] }], null, { context: 262_144 });
    await capped.chat(long(200_000));
    expect(numCtx(capped.t)).toBe(65_536);

    const raised = setup([{ chunks: [msg("a"), done()] }], null, { context: 262_144 });
    await raised.chat({ ...long(200_000), params: { autoContextMax: 131_072 } });
    expect(numCtx(raised.t)).toBe(131_072);

    const small = setup([{ chunks: [msg("a"), done()] }], null, { context: 8_192 });
    await small.chat(long(50_000));
    expect(numCtx(small.t)).toBe(8_192);

    const unknown = setup([{ chunks: [msg("a"), done()] }], null, { context: null });
    await unknown.chat(long(100));
    expect(numCtx(unknown.t)).toBe(24_576);
  });

  it("keeps the window the model is already loaded with when it is large enough", async () => {
    const big = setup([{ chunks: [msg("a"), done()] }], null, { loaded: 262_144 });
    await big.chat(long(100));
    expect(numCtx(big.t)).toBe(262_144);

    const tight = setup([{ chunks: [msg("a"), done()] }], null, { loaded: 8_192 });
    await tight.chat(long(100));
    expect(numCtx(tight.t)).toBe(24_576);
  });

  it("sizes for the whole planned conversation when the request carries a hint", async () => {
    const { t, chat } = setup([{ chunks: [msg("a"), done()] }]);
    await chat({ ...req, contextHint: 20_000 });
    expect(numCtx(t)).toBe(40_960);
  });

  it("uses the profile's context length as is, without asking the server", async () => {
    const { t, lookups, chat } = setup([{ chunks: [msg("a"), done()] }]);
    await chat({ ...req, params: { contextLength: 4096 } });
    expect(numCtx(t)).toBe(4096);
    expect(lookups).toHaveLength(0);
  });

  it("turns the server's context overflow into a context-length error with the sizes", async () => {
    const message =
      "request (40433 tokens) exceeds the available context size (32768 tokens), try increasing it";
    expect(contextOverflow(message)).toEqual({ input: 40433, context: 32768 });
    expect(contextOverflow("out of memory")).toBeNull();
    const { chat } = setup([{ status: 400, chunks: [JSON.stringify({ error: message })] }]);
    await expect(chat()).rejects.toMatchObject({
      kind: "context-length",
      tokens: { input: 40433, context: 32768 },
    });
  });

  it("reports an input the server cut when the user turned its truncation on", async () => {
    const cut = line({
      model: "qwen4:latest",
      message: { role: "assistant", content: "" },
      done: true,
      done_reason: "length",
      prompt_eval_count: 4000,
      eval_count: 5,
    });
    const { chat } = setup([{ chunks: [msg("x"), cut] }]);
    const res = await chat({ ...long(30_000), params: { truncate: true, contextLength: 8192 } });
    expect(res.inputCut).toEqual({ promptTokens: 4000, contextLength: 8192 });
    expect(res.stop).toBe("max-tokens");
  });

  it("sends the user's waits with the chat request", async () => {
    const { t, chat } = setup([{ chunks: [msg("a"), done()] }]);
    await chat({ ...req, params: { startTimeout: 15, idleTimeout: 2 } });
    expect(t.requests[0]!.timeouts).toEqual({ firstByteMs: 900_000, idleMs: 120_000 });
  });
});
