// Tool calls in both adapters: request shapes (tools, tool_choice, results, replay) and streamed calls.
import { describe, expect, it } from "vitest";
import type { AiChatRequest, AiKeyStore, AiProviderConfig, AiToolDef } from "../types";
import { createAnthropicProvider } from "./anthropic";
import { createFakeTransport, sseText, type FakeResponse } from "./fake-transport";
import { createOpenAiCompatibleProvider } from "./openai-compatible";

const keys: AiKeyStore = {
  has: () => Promise.resolve(true),
  set: () => Promise.resolve(),
  remove: () => Promise.resolve(),
  forRequest: () => Promise.resolve("k-1"),
};
const cfg = (kind: AiProviderConfig["kind"]): AiProviderConfig => ({
  id: "p",
  name: "P",
  kind,
  preset: null,
  baseUrl: "https://api.example.test/v1",
  model: "m",
  rememberKey: false,
});
const tool: AiToolDef = {
  name: "read_note",
  description: "Read a note.",
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
};
const history: AiChatRequest["messages"] = [
  { role: "user", content: "What did I plan?" },
  {
    role: "assistant",
    content: "Looking.",
    toolCalls: [{ id: "c1", name: "read_note", input: { id: "N1" } }],
  },
  {
    role: "user",
    content: "Budget used up.",
    toolResults: [{ callId: "c1", content: "the plan", isError: false }],
  },
];
const req = (extra: Partial<AiChatRequest> = {}): AiChatRequest => ({
  model: "m",
  system: "sys",
  messages: history,
  maxTokens: 100,
  effort: null,
  stopSequences: [],
  tools: [tool],
  ...extra,
});
const body = (t: { requests: { body: string | null }[] }, n = 0): Record<string, unknown> =>
  JSON.parse(t.requests[n]!.body!) as Record<string, unknown>;

describe("anthropic adapter with tools", () => {
  const stream = (...data: object[]): string[] =>
    sseText(data.map((d) => ({ event: (d as { type: string }).type, data: d })));
  const setup = (script: FakeResponse[]) => {
    const t = createFakeTransport(script);
    const p = createAnthropicProvider({ now: () => 0 })(cfg("anthropic"), {
      transport: t.transport,
      keys,
    });
    return { t, p };
  };
  const toolTurn = stream(
    {
      type: "message_start",
      message: { model: "m", usage: { input_tokens: 3, output_tokens: 0 } },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "", signature: "" },
    },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Let me read." } },
    { type: "content_block_stop", index: 1 },
    {
      type: "content_block_start",
      index: 2,
      content_block: { type: "tool_use", id: "toolu_1", name: "read_note", input: {} },
    },
    {
      type: "content_block_delta",
      index: 2,
      delta: { type: "input_json_delta", partial_json: '{"id":' },
    },
    {
      type: "content_block_delta",
      index: 2,
      delta: { type: "input_json_delta", partial_json: ' "N2"}' },
    },
    { type: "content_block_stop", index: 2 },
    {
      type: "content_block_start",
      index: 3,
      content_block: { type: "tool_use", id: "toolu_2", name: "outline", input: {} },
    },
    {
      type: "content_block_delta",
      index: 3,
      delta: { type: "input_json_delta", partial_json: "[1,2" },
    },
    { type: "content_block_stop", index: 3 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  );

  it("sends tools, tool_use / tool_result blocks and tool_choice none", async () => {
    const { t, p } = setup([{ chunks: toolTurn }]);
    await p.chat(req({ toolChoice: "none" }), new AbortController().signal, () => undefined);
    const b = body(t);
    expect(b.tools).toEqual([
      { name: "read_note", description: "Read a note.", input_schema: tool.inputSchema },
    ]);
    expect(b.tool_choice).toEqual({ type: "none" });
    expect(b.messages).toEqual([
      { role: "user", content: "What did I plan?" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Looking." },
          { type: "tool_use", id: "c1", name: "read_note", input: { id: "N1" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "c1", content: "the plan" },
          { type: "text", text: "Budget used up." },
        ],
      },
    ]);
  });

  it("collects streamed tool calls and a replay with the signed thinking block", async () => {
    const { p } = setup([{ chunks: toolTurn }]);
    const r = await p.chat(req(), new AbortController().signal, () => undefined);
    expect(r.stop).toBe("tool-use");
    expect(r.text).toBe("Let me read.");
    expect(r.toolCalls).toEqual([
      { id: "toolu_1", name: "read_note", input: { id: "N2" } },
      { id: "toolu_2", name: "outline", input: null }, // not a JSON object
    ]);
    expect(r.replay).toEqual([
      { type: "thinking", thinking: "hmm", signature: "SIG" },
      { type: "text", text: "Let me read." },
      { type: "tool_use", id: "toolu_1", name: "read_note", input: { id: "N2" } },
      { type: "tool_use", id: "toolu_2", name: "outline", input: {} },
    ]);
  });

  it("sends a replay back unchanged and omits tool fields without tools", async () => {
    const { t, p } = setup([{ chunks: toolTurn }, { chunks: toolTurn }]);
    const replay = [{ type: "thinking", thinking: "x", signature: "S" }];
    await p.chat(
      req({
        messages: [
          { role: "user", content: "q" },
          { role: "assistant", content: "", replay },
        ],
      }),
      new AbortController().signal,
      () => undefined,
    );
    expect((body(t).messages as { content: unknown }[])[1]!.content).toEqual(replay);
    const plain = await p.chat(
      req({ tools: undefined, messages: [{ role: "user", content: "q" }] }),
      new AbortController().signal,
      () => undefined,
    );
    expect(body(t, 1).tools).toBeUndefined();
    expect(plain.toolCalls).toBeUndefined();
    expect(plain.replay).toBeUndefined();
  });
});

describe("openai-compatible adapter with tools", () => {
  const setup = (script: FakeResponse[]) => {
    const t = createFakeTransport(script);
    const p = createOpenAiCompatibleProvider({ now: () => 0 })(cfg("openai-compatible"), {
      transport: t.transport,
      keys,
    });
    return { t, p };
  };
  const chunk = (delta: object, finish: string | null = null) => ({
    data: { model: "m", choices: [{ index: 0, delta, finish_reason: finish }] },
  });

  it("sends functions, assistant tool_calls, tool messages and tool_choice none", async () => {
    const { t, p } = setup([
      { chunks: sseText([chunk({ content: "ok" }, "stop"), { data: "[DONE]" }]) },
    ]);
    const r = await p.chat(
      req({ toolChoice: "none" }),
      new AbortController().signal,
      () => undefined,
    );
    expect(r.toolCalls).toEqual([]);
    expect(r.stop).toBe("end");
    const b = body(t);
    expect(b.tools).toEqual([
      {
        type: "function",
        function: { name: "read_note", description: "Read a note.", parameters: tool.inputSchema },
      },
    ]);
    expect(b.tool_choice).toBe("none");
    expect(b.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "What did I plan?" },
      {
        role: "assistant",
        content: "Looking.",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "read_note", arguments: '{"id":"N1"}' } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "the plan" },
      { role: "user", content: "Budget used up." },
    ]);
  });

  it("assembles streamed tool call deltas by index", async () => {
    const { p } = setup([
      {
        chunks: sseText([
          chunk({
            tool_calls: [
              { index: 0, id: "a", type: "function", function: { name: "read_", arguments: "" } },
            ],
          }),
          chunk({ tool_calls: [{ index: 0, function: { name: "note", arguments: '{"id"' } }] }),
          chunk({ tool_calls: [{ index: 0, function: { arguments: ':"N1"}' } }] }),
          chunk({ tool_calls: [{ index: 1, id: "b", function: { name: "list_labels" } }] }),
          chunk({}, "tool_calls"),
          { data: "[DONE]" },
        ]),
      },
    ]);
    const r = await p.chat(req(), new AbortController().signal, () => undefined);
    expect(r.stop).toBe("tool-use");
    expect(r.toolCalls).toEqual([
      { id: "a", name: "read_note", input: { id: "N1" } },
      { id: "b", name: "list_labels", input: {} },
    ]);
  });

  it("accepts whole calls without index or id, object arguments and a 'stop' finish (Ollama)", async () => {
    const { p } = setup([
      {
        chunks: sseText([
          chunk({
            tool_calls: [
              { function: { name: "search_notes", arguments: { query: "plan" } } },
              { function: { name: "read_note", arguments: "not json" } },
            ],
          }),
          chunk({}, "stop"),
          { data: "[DONE]" },
        ]),
      },
    ]);
    const r = await p.chat(req(), new AbortController().signal, () => undefined);
    expect(r.stop).toBe("tool-use");
    expect(r.toolCalls).toEqual([
      { id: "call_0", name: "search_notes", input: { query: "plan" } },
      { id: "call_1", name: "read_note", input: null },
    ]);
  });

  it("drops tool_choice after a server refuses it", async () => {
    const { t, p } = setup([
      { status: 400, chunks: ['{"error":{"message":"unknown field tool_choice"}}'] },
      { chunks: sseText([chunk({ content: "ok" }, "stop"), { data: "[DONE]" }]) },
    ]);
    await p.chat(req({ toolChoice: "none" }), new AbortController().signal, () => undefined);
    expect(body(t, 0).tool_choice).toBe("none");
    expect(body(t, 1).tool_choice).toBeUndefined();
  });
});
