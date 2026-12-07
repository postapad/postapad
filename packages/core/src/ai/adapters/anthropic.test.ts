import { describe, expect, it } from "vitest";
import { AiError } from "../errors";
import type { AiChatRequest, AiKeyStore, AiProviderConfig, AiStreamEvent } from "../types";
import { createAnthropicProvider } from "./anthropic";
import { createFakeTransport, sseText, type FakeResponse } from "./fake-transport";

const KEY = "sk-ant-test-secret-key-123456";
const config: AiProviderConfig = {
  id: "claude",
  name: "Claude",
  kind: "anthropic",
  preset: "anthropic",
  baseUrl: "https://api.example.test/",
  model: "m-1",
  rememberKey: false,
};
const keys = (key: string | null = KEY): AiKeyStore => ({
  has: () => Promise.resolve(key !== null),
  set: () => Promise.resolve(),
  remove: () => Promise.resolve(),
  forRequest: () => Promise.resolve(key),
});
const req: AiChatRequest = {
  model: "m-1",
  system: "be brief",
  messages: [{ role: "user", content: "hi" }],
  maxTokens: 100,
  effort: "high",
  stopSequences: ["END"],
};

const start = {
  type: "message_start",
  message: { model: "m-1", usage: { input_tokens: 12, output_tokens: 1 } },
};
const block = { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
const text = (t: string) => ({
  type: "content_block_delta",
  index: 0,
  delta: { type: "text_delta", text: t },
});
const think = (t: string) => ({
  type: "content_block_delta",
  index: 0,
  delta: { type: "thinking_delta", thinking: t },
});
const mdelta = (reason: string, out = 5) => ({
  type: "message_delta",
  delta: { stop_reason: reason },
  usage: { output_tokens: out },
});
const stopEv = { type: "message_stop" };
const stream = (...data: object[]): string[] =>
  sseText(data.map((d) => ({ event: (d as { type: string }).type, data: d })));

function setup(script: FakeResponse[], key: string | null = KEY) {
  const t = createFakeTransport(script);
  const provider = createAnthropicProvider({ now: () => 0 })(config, {
    transport: t.transport,
    keys: keys(key),
  });
  const events: AiStreamEvent[] = [];
  const chat = (r = req, signal = new AbortController().signal) =>
    provider.chat(r, signal, (e) => events.push(e));
  return { t, provider, events, chat };
}

describe("anthropic adapter", () => {
  it("streams text, thinking and usage and sends the right request", async () => {
    const { t, events, chat } = setup([
      {
        chunks: stream(
          start,
          block,
          think("hmm "),
          text("Hel"),
          text("lo"),
          mdelta("end_turn"),
          stopEv,
        ),
      },
    ]);
    const res = await chat();
    expect(res).toEqual({
      model: "m-1",
      text: "Hello",
      thinking: "hmm ",
      stop: "end",
      usage: { inputTokens: 12, outputTokens: 5 },
    });
    expect(events.map((e) => e.type)).toEqual([
      "start",
      "thinking",
      "text",
      "text",
      "usage",
      "stop",
    ]);
    const r = t.requests[0];
    expect(r?.method).toBe("POST");
    expect(r?.url).toBe("https://api.example.test/v1/messages");
    expect(r?.headers["x-api-key"]).toBe(KEY);
    expect(r?.headers["anthropic-version"]).toBeTruthy();
    expect(r?.headers["anthropic-dangerous-direct-browser-access"]).toBe("true");
    const body = JSON.parse(r?.body ?? "{}") as Record<string, unknown>;
    expect(body).toMatchObject({
      model: "m-1",
      max_tokens: 100,
      stream: true,
      system: "be brief",
      stop_sequences: ["END"],
    });
    expect(body.thinking).toBeUndefined();
    expect(body.output_config).toBeUndefined();
    expect(r?.url).not.toContain(KEY);
    expect(r?.body).not.toContain(KEY);
  });

  it("asks for adaptive thinking and effort only when the model list says it can", async () => {
    const models = {
      data: [
        {
          id: "m-1",
          display_name: "One",
          capabilities: {
            thinking: { types: { adaptive: { supported: true } } },
            effort: { supported: true },
          },
        },
        {
          id: "m-2",
          display_name: "Two",
          capabilities: { thinking: { types: { adaptive: { supported: false } } } },
        },
      ],
      has_more: false,
    };
    const { t, provider, chat } = setup([
      { chunks: [JSON.stringify(models)] },
      { chunks: stream(start, mdelta("end_turn"), stopEv) },
      { chunks: stream(start, mdelta("end_turn"), stopEv) },
    ]);
    const list = await provider.listModels(new AbortController().signal);
    expect(list).toEqual([
      { id: "m-1", name: "One" },
      { id: "m-2", name: "Two" },
    ]);
    expect(t.requests[0]?.method).toBe("GET");
    await chat();
    await chat({ ...req, model: "m-2" });
    const b1 = JSON.parse(t.requests[1]?.body ?? "{}") as Record<string, unknown>;
    expect(b1.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(b1.output_config).toEqual({ effort: "high" });
    const b2 = JSON.parse(t.requests[2]?.body ?? "{}") as Record<string, unknown>;
    expect(b2.thinking).toBeUndefined();
    expect(b2.output_config).toBeUndefined();
  });

  it("sends the profile's sampling values and effort, and reads model limits", async () => {
    const models = {
      data: [{ id: "m-1", display_name: "One", max_input_tokens: 1000000, max_tokens: 128000 }],
      has_more: false,
    };
    const { t, provider, chat } = setup([
      { chunks: [JSON.stringify(models)] },
      { chunks: stream(start, mdelta("end_turn"), stopEv) },
      {
        chunks: [
          JSON.stringify({
            id: "m-1",
            max_input_tokens: 200000,
            max_tokens: 64000,
            capabilities: { effort: { supported: true }, vision: { supported: false } },
          }),
        ],
      },
    ]);
    expect(await provider.listModels(new AbortController().signal)).toEqual([
      { id: "m-1", name: "One", contextLength: 1000000, maxOutputTokens: 128000 },
    ]);
    // The model lists no effort support, but the user set one: it is sent.
    await chat({
      ...req,
      effort: "max",
      params: { temperature: 0.4, topP: 0.8, topK: 10, effort: "max", contextLength: 5000 },
    });
    const b = JSON.parse(t.requests[1]?.body ?? "{}") as Record<string, unknown>;
    expect(b.output_config).toEqual({ effort: "max" });
    expect(b.temperature).toBe(0.4);
    expect(b.top_p).toBe(0.8);
    expect(b.top_k).toBe(10);
    expect(b.context_length).toBeUndefined();
    const d = await provider.describeModel!("m-1", new AbortController().signal);
    expect(t.requests[2]?.url).toBe("https://api.example.test/v1/models/m-1");
    expect(d).toMatchObject({
      contextLength: 200000,
      maxOutputTokens: 64000,
      capabilities: ["effort"],
    });
  });

  it("omits the browser header when told so", async () => {
    const t = createFakeTransport([{ chunks: stream(start, mdelta("end_turn"), stopEv) }]);
    const p = createAnthropicProvider({ directBrowserAccess: false })(config, {
      transport: t.transport,
      keys: keys(),
    });
    await p.chat(req, new AbortController().signal, () => undefined);
    expect(t.requests[0]?.headers["anthropic-dangerous-direct-browser-access"]).toBeUndefined();
  });

  it("maps stop reasons", async () => {
    const r1 = await setup([
      { chunks: stream(start, text("x"), mdelta("max_tokens"), stopEv) },
    ]).chat();
    expect(r1.stop).toBe("max-tokens");
    const r2 = await setup([{ chunks: stream(start, mdelta("stop_sequence"), stopEv) }]).chat();
    expect(r2.stop).toBe("stop-sequence");
    const r3 = await setup([{ chunks: stream(start, mdelta("tool_use"), stopEv) }]).chat();
    expect(r3.stop).toBe("tool-use");
  });

  it("turns a refusal into an error", async () => {
    const { chat } = setup([{ chunks: stream(start, mdelta("refusal"), stopEv) }]);
    await expect(chat()).rejects.toMatchObject({ kind: "refusal" });
  });

  it("maps an error event, and marks it after output when text was shown", async () => {
    const err = { type: "error", error: { type: "overloaded_error", message: "Overloaded" } };
    await expect(setup([{ chunks: stream(start, err) }]).chat()).rejects.toMatchObject({
      kind: "overloaded",
      afterOutput: false,
      retryable: true,
    });
    const e = await setup([{ chunks: stream(start, block, text("part"), err) }])
      .chat()
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AiError);
    expect(e).toMatchObject({ kind: "overloaded", afterOutput: true, retryable: false });
  });

  it("reports a cut stream", async () => {
    const cut = setup([{ chunks: stream(start, block, text("par")), endWith: new Error("reset") }]);
    await expect(cut.chat()).rejects.toMatchObject({ kind: "network", afterOutput: true });
    const early = setup([{ chunks: stream(start, block, text("par")) }]);
    await expect(early.chat()).rejects.toMatchObject({ kind: "network", afterOutput: true });
    const none = setup([{ chunks: stream(start) }]);
    await expect(none.chat()).rejects.toMatchObject({
      kind: "network",
      afterOutput: false,
      retryable: true,
    });
  });

  it("maps HTTP failures and redacts the key from them", async () => {
    const r = setup([
      {
        status: 429,
        headers: { "retry-after": "3" },
        chunks: [JSON.stringify({ error: { message: `slow down ${KEY}` } })],
      },
    ]);
    const e = await r.chat().catch((x: unknown) => x);
    expect(e).toMatchObject({ kind: "rate-limit", status: 429, retryAfterMs: 3000 });
    expect((e as Error).message).not.toContain(KEY);
    const auth = setup([{ status: 401, chunks: ['{"error":{"message":"bad key"}}'] }]);
    await expect(auth.chat()).rejects.toMatchObject({ kind: "auth" });
  });

  it("never lets the key reach an error from the transport", async () => {
    const r = setup([{ reject: new Error(`connect failed for ${KEY}`) }]);
    const e = await r.chat().catch((x: unknown) => x);
    expect(e).toMatchObject({ kind: "network" });
    expect((e as Error).message).not.toContain(KEY);
  });

  it("needs a key", async () => {
    const r = setup([], null);
    await expect(r.chat()).rejects.toMatchObject({ kind: "config" });
    expect(r.t.requests).toHaveLength(0);
  });

  it("passes the desktop placeholder through as the key header", async () => {
    const r = setup(
      [{ chunks: stream(start, mdelta("end_turn"), stopEv) }],
      "postapad-ai-key-placeholder",
    );
    await r.chat();
    expect(r.t.requests[0]?.headers["x-api-key"]).toBe("postapad-ai-key-placeholder");
  });

  it("aborts mid-stream without further events", async () => {
    const ac = new AbortController();
    const t = createFakeTransport([
      { chunks: stream(start, block, text("a"), text("b"), text("c")), hang: true },
    ]);
    const p = createAnthropicProvider()(config, { transport: t.transport, keys: keys() });
    const seen: AiStreamEvent[] = [];
    const run = p.chat(req, ac.signal, (e) => {
      seen.push(e);
      if (e.type === "text") ac.abort();
    });
    await expect(run).rejects.toMatchObject({ kind: "aborted" });
    expect(seen.map((e) => e.type)).toEqual(["start", "text"]);
  });

  it("aborts a stream that goes silent", async () => {
    const ac = new AbortController();
    const t = createFakeTransport([{ chunks: stream(start), hang: true }]);
    const p = createAnthropicProvider()(config, { transport: t.transport, keys: keys() });
    const run = p.chat(req, ac.signal, (e) => {
      if (e.type === "start") queueMicrotask(() => ac.abort());
    });
    await expect(run).rejects.toMatchObject({ kind: "aborted" });
  });

  it("does not send anything when already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const r = setup([{ chunks: [] }]);
    await expect(r.chat(req, ac.signal)).rejects.toMatchObject({ kind: "aborted" });
    expect(r.t.requests).toHaveLength(0);
  });
});

describe("anthropic adapter: answer limit without a user limit", () => {
  const answer = { chunks: stream(start, block, text("ok"), mdelta("end_turn"), stopEv) };
  it("asks the Models API once and sends the model's own maximum", async () => {
    const model = {
      chunks: [JSON.stringify({ id: "m-1", max_input_tokens: 1000000, max_tokens: 128000 })],
    };
    const { t, chat } = setup([model, answer, answer]);
    await chat({ ...req, maxTokens: null });
    await chat({ ...req, maxTokens: null });
    expect(t.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET https://api.example.test/v1/models/m-1",
      "POST https://api.example.test/v1/messages",
      "POST https://api.example.test/v1/messages",
    ]);
    const body = JSON.parse(t.requests[1]?.body ?? "{}") as Record<string, unknown>;
    expect(body.max_tokens).toBe(128000);
  });
  it("falls back to a size every current model accepts when the model can't be looked up", async () => {
    const { t, chat } = setup([{ status: 404, chunks: ["{}"] }, answer]);
    await chat({ ...req, maxTokens: null });
    const body = JSON.parse(t.requests[1]?.body ?? "{}") as Record<string, unknown>;
    expect(body.max_tokens).toBe(64000);
  });
  it("sends the user's own limit as is", async () => {
    const { t, chat } = setup([answer]);
    await chat({ ...req, maxTokens: 777 });
    expect(t.requests).toHaveLength(1);
    expect((JSON.parse(t.requests[0]?.body ?? "{}") as { max_tokens: number }).max_tokens).toBe(
      777,
    );
  });
});
