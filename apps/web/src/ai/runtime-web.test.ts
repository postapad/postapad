// Endpoint web search through the runtime: the model's tool call reaches the search server only after the user's
// answer, with the query alone in the URL, and the answer carries its sources.
import { describe, expect, it } from "vitest";
import {
  createFakeTransport,
  newAiSettings,
  sseText,
  type AiHttpRequest,
  type AiSettings,
  type VaultReader,
} from "@postapad/core";
import { createAiRuntime } from "./runtime";
import type { SecretStore } from "./secret-store";

const secrets: SecretStore = {
  has: () => Promise.resolve(false),
  get: () => Promise.resolve(null),
  set: () => Promise.resolve(),
  remove: () => Promise.resolve(),
};
const settings = (ask: boolean): AiSettings => ({
  ...newAiSettings(),
  enabled: true,
  providers: [
    {
      id: "p",
      name: "p",
      kind: "openai-compatible",
      preset: null,
      baseUrl: "https://llm.example.test/v1",
      model: "m",
      rememberKey: false,
    },
  ],
  web: {
    enabled: true,
    mode: "endpoint",
    endpoint: "https://search.example.test",
    askBeforeSearch: ask,
    maxSearches: 2,
  },
});
const toolCall = sseText([
  {
    data: {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "c1",
                function: { name: "web_search", arguments: '{"query":"my private idea"}' },
              },
            ],
          },
        },
      ],
    },
  },
  { data: { choices: [{ delta: {}, finish_reason: "tool_calls" }] } },
  { data: "[DONE]" },
]);
const answer = sseText([
  { data: { choices: [{ delta: { content: "Found it [web:1]." } }] } },
  { data: { choices: [{ delta: {}, finish_reason: "stop" }] } },
  { data: "[DONE]" },
]);
const reader = {} as VaultReader;
const request = {
  model: "m",
  system: null,
  messages: [{ role: "user" as const, content: "look it up" }],
  maxTokens: 50,
  effort: null,
  stopSequences: [],
};

function setup(ask: boolean, answerQuery: string | null, canAsk = true) {
  const asked: string[] = [];
  const seen: AiHttpRequest[] = [];
  const fake = createFakeTransport((req) => {
    seen.push(req);
    if (req.url.startsWith("https://search.example.test"))
      return {
        chunks: ['{"results":[{"url":"https://a.test/p","title":"A","content":"the fact"}]}'],
      };
    if (!req.url.endsWith("/chat/completions")) return { status: 404, chunks: ["{}"] };
    return {
      chunks:
        seen.filter((r) => r.url.endsWith("/chat/completions")).length === 1 ? toolCall : answer,
    };
  });
  const rt = createAiRuntime({
    settings: () => settings(ask),
    platform: { kind: "web", secrets },
    transport: fake.transport,
    retry: { sleep: () => Promise.resolve(), random: () => 0 },
    vaultReader: () => reader,
    ...(canAsk
      ? { askWebQuery: (q: string) => (asked.push(q), Promise.resolve(answerQuery)) }
      : {}),
  })!;
  return { rt, asked, seen };
}
const run = (rt: NonNullable<ReturnType<typeof createAiRuntime>>) =>
  rt.run(
    {
      providerId: "p",
      model: "m",
      request,
      web: "endpoint",
      harness: { instructions: "chat", question: "look it up" },
    },
    new AbortController().signal,
    () => undefined,
  );

describe("runtime endpoint web search", () => {
  it("asks first, searches with the edited query only in the URL, and returns sources", async () => {
    const { rt, asked, seen } = setup(true, "edited words");
    const res = await run(rt);
    expect(asked).toEqual(["my private idea"]);
    const search = seen.find((r) => r.url.startsWith("https://search.example.test"))!;
    expect(search.url).toBe("https://search.example.test/search?q=edited%20words&format=json");
    expect(search.headers).toEqual({ accept: "application/json" });
    expect(res.web?.sources[0]).toMatchObject({
      url: "https://a.test/p",
      cited: true,
      via: "endpoint",
    });
  });

  it("offers no search tool when each query must be confirmed and nothing can ask", async () => {
    const { rt, seen } = setup(true, "unused", false);
    await run(rt).catch(() => undefined);
    expect(seen.some((r) => r.url.startsWith("https://search.example.test"))).toBe(false);
    for (const r of seen) expect(r.body ?? "").not.toContain("web_search");
  });

  it("makes no search request when the user stops it", async () => {
    const { rt, seen } = setup(true, null);
    const res = await run(rt);
    expect(seen.some((r) => r.url.startsWith("https://search.example.test"))).toBe(false);
    expect(res.web?.queries ?? []).toEqual([]);
  });
});
