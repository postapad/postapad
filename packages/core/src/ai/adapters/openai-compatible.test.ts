import { describe, expect, it } from "vitest";
import type { AiChatRequest, AiKeyStore, AiProviderConfig, AiStreamEvent } from "../types";
import { createFakeTransport, sseText, type FakeResponse } from "./fake-transport";
import { createOpenAiCompatibleProvider } from "./openai-compatible";

const KEY = "sk-test-secret-key-abcdef123456";
const config: AiProviderConfig = {
  id: "local",
  name: "Local",
  kind: "openai-compatible",
  preset: "custom",
  baseUrl: "http://localhost:11434/v1/",
  model: "m",
  rememberKey: false,
};
const keys = (key: string | null): AiKeyStore => ({
  has: () => Promise.resolve(key !== null),
  set: () => Promise.resolve(),
  remove: () => Promise.resolve(),
  forRequest: () => Promise.resolve(key),
});
const req: AiChatRequest = {
  model: "m",
  system: "sys",
  messages: [{ role: "user", content: "hi" }],
  maxTokens: 50,
  effort: "low",
  stopSequences: ["END"],
};
const chunk = (content: string, extra: object = {}) => ({
  model: "served",
  choices: [{ index: 0, delta: { content }, finish_reason: null }],
  ...extra,
});
const fin = (reason: string) => ({
  model: "served",
  choices: [{ index: 0, delta: {}, finish_reason: reason }],
});
const usage = { model: "served", choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } };
const sse = (...data: unknown[]): string[] =>
  sseText(data.map((d) => ({ data: d as object | string })));

function setup(script: FakeResponse[], key: string | null = null) {
  const t = createFakeTransport(script);
  const provider = createOpenAiCompatibleProvider({ now: () => 0 })(config, {
    transport: t.transport,
    keys: keys(key),
  });
  const events: AiStreamEvent[] = [];
  const chat = (signal = new AbortController().signal) =>
    provider.chat(req, signal, (e) => events.push(e));
  return { t, provider, events, chat };
}

describe("openai-compatible adapter", () => {
  it("streams chunks, usage and [DONE]", async () => {
    const { t, events, chat } = setup([
      { chunks: sse(chunk("Hel"), chunk("lo"), fin("stop"), usage, "[DONE]") },
    ]);
    const res = await chat();
    expect(res).toEqual({
      model: "served",
      text: "Hello",
      thinking: "",
      stop: "end",
      usage: { inputTokens: 7, outputTokens: 3 },
    });
    expect(events.map((e) => e.type)).toEqual(["start", "text", "text", "usage", "stop"]);
    const r = t.requests[0];
    expect(r?.url).toBe("http://localhost:11434/v1/chat/completions");
    expect(r?.headers.authorization).toBeUndefined();
    const body = JSON.parse(r?.body ?? "{}") as Record<string, unknown>;
    expect(body).toMatchObject({
      model: "m",
      stream: true,
      max_tokens: 50,
      stop: ["END"],
      stream_options: { include_usage: true },
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
    });
    expect(body.reasoning_effort).toBeUndefined();
  });

  it("sends the key as a bearer token only when there is one, never in the URL", async () => {
    const r = setup([{ chunks: sse(chunk("a"), fin("stop"), "[DONE]") }], KEY);
    await r.chat();
    expect(r.t.requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(r.t.requests[0]?.url).not.toContain(KEY);
    expect(r.t.requests[0]?.body).not.toContain(KEY);
  });

  it("splits <think> blocks across chunk borders and reads reasoning_content", async () => {
    const { chat, events } = setup([
      {
        chunks: sse(
          chunk("<thi"),
          chunk("nk>plan</th"),
          chunk("ink>\n\nAnswer"),
          { choices: [{ delta: { reasoning_content: "deep" } }] },
          fin("length"),
          "[DONE]",
        ),
      },
    ]);
    const res = await chat();
    expect(res).toMatchObject({ text: "Answer", thinking: "plandeep", stop: "max-tokens" });
    expect(events.filter((e) => e.type === "text")).toEqual([{ type: "text", text: "Answer" }]);
  });

  it("skips malformed and non-JSON lines", async () => {
    const { chat } = setup([
      {
        chunks: [
          ": keep-alive\n\n",
          "data: {not json\n\n",
          ...sse(chunk("ok"), fin("stop"), "[DONE]"),
        ],
      },
    ]);
    expect((await chat()).text).toBe("ok");
  });

  it("accepts a stream that ends after finish_reason without [DONE]", async () => {
    const { chat } = setup([{ chunks: sse(chunk("ok"), fin("stop")) }]);
    expect((await chat()).stop).toBe("end");
  });

  it("reports a stream that ends without finishing", async () => {
    const { chat } = setup([{ chunks: sse(chunk("par")) }]);
    await expect(chat()).rejects.toMatchObject({
      kind: "network",
      afterOutput: true,
      retryable: false,
    });
    const cut = setup([{ chunks: sse(chunk("par")), endWith: new Error("reset") }]);
    await expect(cut.chat()).rejects.toMatchObject({ kind: "network", afterOutput: true });
  });

  it("reports an error object in the stream and a content filter", async () => {
    const e = setup([{ chunks: sse(chunk("a"), { error: { message: `broke ${KEY}` } }) }], KEY);
    const err = await e.chat().catch((x: unknown) => x);
    expect(err).toMatchObject({ kind: "http", afterOutput: true });
    expect((err as Error).message).not.toContain(KEY);
    const f = setup([{ chunks: sse(fin("content_filter"), "[DONE]") }]);
    await expect(f.chat()).rejects.toMatchObject({ kind: "refusal" });
  });

  it("retries without stream_options when the server refuses it", async () => {
    const { t, chat, events } = setup([
      { status: 400, chunks: ['{"error":{"message":"Unknown parameter: stream_options"}}'] },
      { chunks: sse(chunk("ok"), fin("stop"), "[DONE]") },
      { chunks: sse(chunk("again"), fin("stop"), "[DONE]") },
    ]);
    expect((await chat()).text).toBe("ok");
    expect(JSON.parse(t.requests[1]?.body ?? "{}")).not.toHaveProperty("stream_options");
    expect(events.filter((e) => e.type === "start")).toHaveLength(1);
    await chat();
    expect(JSON.parse(t.requests[2]?.body ?? "{}")).not.toHaveProperty("stream_options");
  });

  it("switches to max_completion_tokens when asked to", async () => {
    const { t, chat } = setup([
      { status: 400, chunks: ['{"error":{"message":"Use max_completion_tokens instead"}}'] },
      { chunks: sse(chunk("ok"), fin("stop"), "[DONE]") },
    ]);
    await chat();
    const b = JSON.parse(t.requests[1]?.body ?? "{}") as Record<string, unknown>;
    expect(b.max_completion_tokens).toBe(50);
    expect(b.max_tokens).toBeUndefined();
  });

  it("maps HTTP errors", async () => {
    const r = setup([{ status: 503, chunks: ['{"error":"model is loading"}'] }]);
    await expect(r.chat()).rejects.toMatchObject({ kind: "overloaded", retryable: true });
    const n = setup([{ status: 404, chunks: ["{}"] }]);
    await expect(n.chat()).rejects.toMatchObject({ kind: "not-found" });
  });

  it("lists models", async () => {
    const { provider, t } = setup([
      { chunks: [JSON.stringify({ data: [{ id: "a" }, { id: "b" }, {}] })] },
    ]);
    expect(await provider.listModels(new AbortController().signal)).toEqual([
      { id: "a", name: null },
      { id: "b", name: null },
    ]);
    expect(t.requests[0]?.url).toBe("http://localhost:11434/v1/models");
  });

  it("aborts mid-stream without further events", async () => {
    const ac = new AbortController();
    const t = createFakeTransport([
      { chunks: sse(chunk("a"), chunk("b"), chunk("c")), hang: true },
    ]);
    const p = createOpenAiCompatibleProvider()(config, {
      transport: t.transport,
      keys: keys(null),
    });
    const seen: AiStreamEvent[] = [];
    const run = p.chat(req, ac.signal, (e) => {
      seen.push(e);
      if (e.type === "text") ac.abort();
    });
    await expect(run).rejects.toMatchObject({ kind: "aborted" });
    expect(seen.map((e) => e.type)).toEqual(["start", "text"]);
  });

  it("sends the profile's parameters under their chat-completions names", async () => {
    const { t, provider } = setup([{ chunks: sse(chunk("ok"), fin("stop"), "[DONE]") }]);
    await provider.chat(
      {
        ...req,
        params: {
          temperature: 0.3,
          topP: 0.9,
          seed: 7,
          presencePenalty: 0.2,
          frequencyPenalty: -0.2,
          topK: 40,
          minP: 0.05,
          effort: "minimal",
          contextLength: 8192,
          maxOutputTokens: 50,
        },
      },
      new AbortController().signal,
      () => undefined,
    );
    const b = JSON.parse(t.requests[0]?.body ?? "{}") as Record<string, unknown>;
    expect(b).toMatchObject({
      temperature: 0.3,
      top_p: 0.9,
      seed: 7,
      presence_penalty: 0.2,
      frequency_penalty: -0.2,
      top_k: 40,
      min_p: 0.05,
      reasoning_effort: "minimal",
      max_tokens: 50,
    });
    expect(b.num_ctx).toBeUndefined();
    expect(b.context_length).toBeUndefined();
  });

  it("sends no parameter the profile leaves unset", async () => {
    const { t, chat } = setup([{ chunks: sse(chunk("ok"), fin("stop"), "[DONE]") }]);
    await chat();
    const b = JSON.parse(t.requests[0]?.body ?? "{}") as Record<string, unknown>;
    for (const k of ["temperature", "top_p", "seed", "reasoning_effort", "top_k"])
      expect(b[k], k).toBeUndefined();
  });

  it("reads a context length from the model list when the server gives one", async () => {
    const { provider } = setup([
      {
        chunks: [
          JSON.stringify({
            data: [
              { id: "a", context_length: 131072 },
              { id: "b", max_model_len: 8192 },
              { id: "c" },
            ],
          }),
        ],
      },
    ]);
    expect(await provider.listModels(new AbortController().signal)).toEqual([
      { id: "a", name: null, contextLength: 131072 },
      { id: "b", name: null, contextLength: 8192 },
      { id: "c", name: null },
    ]);
  });
});

describe("openai-compatible adapter: no default answer limit", () => {
  it("sends neither max_tokens nor max_completion_tokens unless the request sets a limit", async () => {
    const { t, provider } = setup([{ chunks: sse(chunk("a"), fin("stop"), "[DONE]") }]);
    await provider.chat({ ...req, maxTokens: null }, new AbortController().signal, () => undefined);
    const body = JSON.parse(t.requests[0]?.body ?? "{}") as Record<string, unknown>;
    expect(body).not.toHaveProperty("max_tokens");
    expect(body).not.toHaveProperty("max_completion_tokens");
  });
});
