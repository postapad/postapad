import { describe, expect, it } from "vitest";
import type { AiChatRequest, AiKeyStore, AiProviderConfig } from "../types";
import { createAnthropicProvider } from "./anthropic";
import { createFakeTransport, sseText } from "./fake-transport";

const config: AiProviderConfig = {
  id: "claude",
  name: "Claude",
  kind: "anthropic",
  preset: "anthropic",
  baseUrl: "https://api.example.test",
  model: "m-1",
  rememberKey: false,
};
const keys: AiKeyStore = {
  has: () => Promise.resolve(true),
  set: () => Promise.resolve(),
  remove: () => Promise.resolve(),
  forRequest: () => Promise.resolve("sk-ant-test-key-123456"),
};
const req: AiChatRequest = {
  model: "m-1",
  system: null,
  messages: [{ role: "user", content: "what is new?" }],
  maxTokens: 100,
  effort: null,
  stopSequences: [],
  webSearch: { maxUses: 3 },
};
const stream = (...data: object[]): string[] =>
  sseText(data.map((d) => ({ event: (d as { type: string }).type, data: d })));
const start = {
  type: "message_start",
  message: { model: "m-1", usage: { input_tokens: 10, output_tokens: 1 } },
};
const bs = (index: number, content_block: object) => ({
  type: "content_block_start",
  index,
  content_block,
});
const delta = (index: number, d: object) => ({ type: "content_block_delta", index, delta: d });
const end = (reason: string) => [
  { type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: 7 } },
  { type: "message_stop" },
];

const run = (script: Parameters<typeof createFakeTransport>[0]) => {
  const t = createFakeTransport(script);
  const p = createAnthropicProvider({ now: () => 0 })(config, { transport: t.transport, keys });
  return { t, chat: () => p.chat(req, new AbortController().signal, () => undefined) };
};

const searchTurn = (): object[] => [
  start,
  bs(0, { type: "server_tool_use", id: "s1", name: "web_search", input: {} }),
  delta(0, { type: "input_json_delta", partial_json: '{"query":"pos' }),
  delta(0, { type: "input_json_delta", partial_json: 'tapad news"}' }),
  bs(1, {
    type: "web_search_tool_result",
    tool_use_id: "s1",
    content: [
      {
        type: "web_search_result",
        url: "https://a.example/x",
        title: "A page",
        encrypted_content: "e1",
      },
      {
        type: "web_search_result",
        url: "https://b.example/y",
        title: "B page",
        encrypted_content: "e2",
      },
    ],
  }),
  bs(2, { type: "text", text: "" }),
  delta(2, { type: "text_delta", text: "It shipped." }),
  delta(2, {
    type: "citations_delta",
    citation: {
      type: "web_search_result_location",
      url: "https://a.example/x",
      title: "A page",
      cited_text: "Postapad shipped today",
      encrypted_index: "i",
    },
  }),
];

describe("anthropic web search", () => {
  it("declares the server tool and maps results and citations to sources", async () => {
    const { t, chat } = run([{ chunks: stream(...searchTurn(), ...end("end_turn")) }]);
    const res = await chat();
    const body = JSON.parse(t.requests[0]!.body ?? "") as { tools: unknown[] };
    expect(body.tools).toEqual([{ type: "web_search_20250305", name: "web_search", max_uses: 3 }]);
    expect(res.text).toBe("It shipped.");
    expect(res.web?.queries).toEqual(["postapad news"]);
    expect(res.web?.sources).toEqual([
      {
        url: "https://a.example/x",
        title: "A page",
        snippet: "Postapad shipped today",
        via: "native",
        cited: true,
      },
      { url: "https://b.example/y", title: "B page", snippet: "", via: "native", cited: false },
    ]);
    expect(res.web?.errors).toEqual([]);
  });

  it("records an error result (HTTP 200) instead of failing", async () => {
    const { chat } = run([
      {
        chunks: stream(
          start,
          bs(0, { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "q" } }),
          bs(1, {
            type: "web_search_tool_result",
            tool_use_id: "s1",
            content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" },
          }),
          bs(2, { type: "text", text: "" }),
          delta(2, { type: "text_delta", text: "No search." }),
          ...end("end_turn"),
        ),
      },
    ]);
    const res = await chat();
    expect(res.text).toBe("No search.");
    expect(res.web?.errors).toEqual(["max_uses_exceeded"]);
    expect(res.web?.sources).toEqual([]);
  });

  it("continues a paused turn with the blocks so far and sums usage", async () => {
    const { t, chat } = run([
      {
        chunks: stream(
          start,
          bs(0, { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "q" } }),
          ...end("pause_turn"),
        ),
      },
      {
        chunks: stream(
          start,
          bs(0, { type: "text", text: "" }),
          delta(0, { type: "text_delta", text: "Done." }),
          ...end("end_turn"),
        ),
      },
    ]);
    const res = await chat();
    expect(t.requests).toHaveLength(2);
    const second = JSON.parse(t.requests[1]!.body ?? "") as {
      messages: { role: string; content: unknown }[];
    };
    const last = second.messages[second.messages.length - 1]!;
    expect(last.role).toBe("assistant");
    expect(last.content).toEqual([
      { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "q" } },
    ]);
    expect(res.text).toBe("Done.");
    expect(res.stop).toBe("end");
    expect(res.usage).toEqual({ inputTokens: 20, outputTokens: 14 });
    expect(res.web?.queries).toEqual(["q"]);
  });

  it("sends no web tool when the request does not ask for it", async () => {
    const t = createFakeTransport([
      {
        chunks: stream(
          start,
          bs(0, { type: "text", text: "" }),
          delta(0, { type: "text_delta", text: "x" }),
          ...end("end_turn"),
        ),
      },
    ]);
    const p = createAnthropicProvider({ now: () => 0 })(config, { transport: t.transport, keys });
    const plain: AiChatRequest = { ...req };
    delete plain.webSearch;
    const res = await p.chat(plain, new AbortController().signal, () => undefined);
    expect((JSON.parse(t.requests[0]!.body ?? "") as { tools?: unknown }).tools).toBeUndefined();
    expect(res.web).toBeUndefined();
  });
});
