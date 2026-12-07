import { describe, expect, it } from "vitest";
import { createFakeTransport } from "./adapters/fake-transport";
import { AiError } from "./errors";
import { newAiSettings, normalizeAiSettings } from "./config";
import {
  WebToolSession,
  cleanWebUrl,
  createSearxngSearcher,
  parseSearxngResponse,
  resolveWebMode,
  searxngUrl,
  webSearchOrigins,
  withWebSources,
  type WebSearcher,
} from "./web";
import type { AiSettings } from "./types";

const ai = (
  web: Partial<AiSettings["web"]>,
  kind: "anthropic" | "ollama" = "anthropic",
): AiSettings => ({
  ...newAiSettings(),
  enabled: true,
  providers: [
    {
      id: "p",
      name: "P",
      kind,
      preset: null,
      baseUrl: kind === "ollama" ? "http://localhost:11434" : "https://api.example.test",
      model: "m",
      rememberKey: false,
    },
  ],
  web: { ...newAiSettings().web, enabled: true, ...web },
});

describe("SearXNG response validation", () => {
  it("keeps valid results and drops unsafe or malformed ones", () => {
    const hits = parseSearxngResponse(
      JSON.stringify({
        results: [
          { url: "https://Example.com/a#frag", title: "  A\n title ", content: "text\u0000 here" },
          { url: "javascript:alert(1)", title: "bad" },
          { url: "https://user:pw@evil.test/", title: "creds" },
          { url: "https://example.com/a", title: "dup" },
          "nope",
          { title: "no url" },
          { url: "https://b.test/x" },
        ],
      }),
    );
    expect(hits).toEqual([
      { url: "https://example.com/a", title: "A title", snippet: "text here" },
      { url: "https://b.test/x", title: "https://b.test/x", snippet: "" },
    ]);
  });
  it("rejects a response of the wrong shape", () => {
    for (const bad of ["not json", "[]", "{}", '{"results":"x"}'])
      expect(() => parseSearxngResponse(bad)).toThrow(AiError);
  });
  it("caps the number of results and the text lengths", () => {
    const results = Array.from({ length: 30 }, (_, i) => ({
      url: `https://h${i}.test/`,
      title: "t".repeat(900),
      content: "c".repeat(9000),
    }));
    const hits = parseSearxngResponse(JSON.stringify({ results }));
    expect(hits).toHaveLength(8);
    expect(hits[0]!.title.length).toBeLessThanOrEqual(200);
    expect(hits[0]!.snippet.length).toBeLessThanOrEqual(500);
  });
  it("accepts only http(s) addresses", () => {
    expect(cleanWebUrl("ftp://x.test/")).toBeNull();
    expect(cleanWebUrl("https://x.test/a b")).toBeNull();
    expect(cleanWebUrl("http://localhost:8080/p?q=1")).toBe("http://localhost:8080/p?q=1");
  });
});

describe("endpoint request", () => {
  it("puts only the query in the URL and no key anywhere", async () => {
    const t = createFakeTransport([{ chunks: ['{"results":[{"url":"https://a.test/"}]}'] }]);
    const s = createSearxngSearcher({
      transport: t.transport,
      base: "https://s.test/",
      now: () => 0,
    });
    await s.search("a&b c", new AbortController().signal);
    const r = t.requests[0]!;
    expect(r.url).toBe("https://s.test/search?q=a%26b%20c&format=json");
    expect(searxngUrl("https://s.test", "x")).toBe("https://s.test/search?q=x&format=json");
    expect(Object.keys(r.headers)).toEqual(["accept"]);
    expect(r.body).toBeNull();
  });
});

describe("web tool session", () => {
  const searcher = (calls: string[]): WebSearcher => ({
    search: (q) => {
      calls.push(q);
      return Promise.resolve([{ url: "https://a.test/", title: "A", snippet: "snip" }]);
    },
  });
  const sig = new AbortController().signal;

  it("asks before each query and fetches nothing before it is allowed", async () => {
    const calls: string[] = [];
    let release: (v: string | null) => void = () => undefined;
    const s = new WebToolSession({
      searcher: searcher(calls),
      maxSearches: 3,
      ask: () => new Promise((r) => (release = r)),
    });
    const p = s.run({ query: "secret idea" }, sig);
    await Promise.resolve();
    expect(calls).toEqual([]);
    release("edited idea");
    const out = await p;
    expect(calls).toEqual(["edited idea"]);
    expect(out.content).toContain("[web:1] A");
    expect(s.result("see [web:1]").sources[0]!.cited).toBe(true);
  });
  it("Stop refuses this and every later query", async () => {
    const calls: string[] = [];
    const s = new WebToolSession({
      searcher: searcher(calls),
      maxSearches: 3,
      ask: () => Promise.resolve(null),
    });
    expect((await s.run({ query: "a" }, sig)).isError).toBe(true);
    expect((await s.run({ query: "b" }, sig)).isError).toBe(true);
    expect(calls).toEqual([]);
  });
  it("enforces the search budget and validates input", async () => {
    const calls: string[] = [];
    const s = new WebToolSession({ searcher: searcher(calls), maxSearches: 1 });
    expect((await s.run({ query: "" }, sig)).isError).toBe(true);
    expect((await s.run(null, sig)).isError).toBe(true);
    expect((await s.run({ query: "one" }, sig)).isError).toBe(false);
    expect((await s.run({ query: "two" }, sig)).isError).toBe(true);
    expect(calls).toEqual(["one"]);
  });
  it("turns a failing search into an error result", async () => {
    const s = new WebToolSession({
      searcher: { search: () => Promise.reject(new AiError("http", "x")) },
      maxSearches: 2,
    });
    const out = await s.run({ query: "q" }, sig);
    expect(out.isError).toBe(true);
    expect(s.result("").errors).toEqual(["http"]);
  });
});

describe("settings and modes", () => {
  it("is off by default and normalizes bad values", () => {
    expect(newAiSettings().web.enabled).toBe(false);
    const n = normalizeAiSettings({
      web: {
        enabled: true,
        mode: "x",
        endpoint: "http://x.test",
        maxSearches: 99,
        askBeforeSearch: false,
      },
    });
    expect(n.web).toEqual({
      enabled: true,
      mode: "native",
      endpoint: "",
      askBeforeSearch: false,
      maxSearches: 3,
    });
  });
  it("chooses native for Anthropic, the endpoint otherwise, else nothing", () => {
    expect(resolveWebMode(ai({}), "anthropic", "web")).toBe("native");
    expect(resolveWebMode(ai({}, "ollama"), "ollama", "web")).toBeNull();
    expect(resolveWebMode(ai({ endpoint: "https://s.test" }, "ollama"), "ollama", "web")).toBe(
      "endpoint",
    );
    expect(
      resolveWebMode(ai({ mode: "endpoint", endpoint: "https://s.test" }), "anthropic", "web"),
    ).toBe("endpoint");
    expect(resolveWebMode(ai({ enabled: false }), "anthropic", "web")).toBeNull();
  });
  it("admits the endpoint origin only while search is on and the URL is allowed", () => {
    expect(webSearchOrigins(ai({ endpoint: "https://s.test/x" }), "web")).toEqual([
      "https://s.test",
    ]);
    expect(webSearchOrigins(ai({ endpoint: "http://192.168.1.5:8080" }), "web")).toEqual([]);
    expect(webSearchOrigins(ai({ endpoint: "http://192.168.1.5:8080" }), "desktop")).toEqual([
      "http://192.168.1.5:8080",
    ]);
    expect(webSearchOrigins(ai({ enabled: false, endpoint: "https://s.test" }), "web")).toEqual([]);
  });
  it("adds a source list to text for a note", () => {
    const web = {
      queries: [],
      errors: [],
      sources: [
        { url: "https://a.test/", title: "A", snippet: "", via: "endpoint" as const, cited: true },
        { url: "https://b.test/", title: "B", snippet: "", via: "endpoint" as const, cited: false },
      ],
    };
    expect(withWebSources("Yes [web:1].", web)).toBe(
      "Yes [1].\n\nSources:\n- [1] A - https://a.test/",
    );
    expect(withWebSources("Plain.", undefined)).toBe("Plain.");
  });
});
