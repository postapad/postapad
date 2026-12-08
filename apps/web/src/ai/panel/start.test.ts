import { describe, expect, it } from "vitest";
import {
  estimateTokens,
  newAiSettings,
  type AiProviderConfig,
  type AiSettings,
} from "@postapad/core";
import { buildRequest, resolveTarget, withWebProvenance } from "./start";

const provider = (id: string, model: string | null): AiProviderConfig => ({
  id,
  name: id,
  kind: "openai-compatible",
  preset: null,
  baseUrl: "http://localhost:11434/v1",
  model,
  rememberKey: false,
});

function settings(patch: Partial<AiSettings>): AiSettings {
  return { ...newAiSettings(), enabled: true, providers: [provider("p1", "m1")], ...patch };
}
const opts = { prompt: "Summarize", context: { noteId: "n1", text: "0123456789ABCDEF" } };

describe("resolveTarget", () => {
  it("uses the default provider and its model", () => {
    expect(resolveTarget(settings({ defaultProvider: "p1" }), opts)).toEqual({
      providerId: "p1",
      model: "m1",
    });
  });
  it("needs the picker for 'Ask each time' (no default provider)", () => {
    expect(resolveTarget(settings({}), opts)).toBeNull();
  });
  it("needs the picker when the provider has no model", () => {
    const ai = settings({ providers: [provider("p1", null)], defaultProvider: "p1" });
    expect(resolveTarget(ai, opts)).toBeNull();
    expect(resolveTarget(ai, { ...opts, model: "x" })).toEqual({ providerId: "p1", model: "x" });
  });
  it("explicit options win over the task preference", () => {
    const ai = settings({
      providers: [provider("p1", "m1"), provider("p2", "m2")],
      defaultProvider: "p1",
      tasks: { ask: { provider: "p2", model: "tm" } },
    });
    expect(resolveTarget(ai, opts)).toEqual({ providerId: "p2", model: "tm" });
    expect(resolveTarget(ai, { ...opts, providerId: "p1", model: "z" })).toEqual({
      providerId: "p1",
      model: "z",
    });
  });
  it("a task set to ask, or an unknown provider, asks", () => {
    const ai = settings({
      defaultProvider: "p1",
      tasks: { ask: { provider: "ask", model: null } },
    });
    expect(resolveTarget(ai, opts)).toBeNull();
    expect(
      resolveTarget(settings({ defaultProvider: "p1" }), { ...opts, providerId: "nope" }),
    ).toBeNull();
  });
});

const textOf = (content: string): string => content.slice("Summarize\n\n---\n\n".length);

describe("buildRequest", () => {
  it("puts the prompt first, cuts the context to the user's input limit, and carries no key", () => {
    const req = buildRequest(provider("p1", "m1"), opts, "m1", { inputChars: 10 });
    expect(req.messages).toEqual([{ role: "user", content: "Summarize\n\n---\n\n0123456789" }]);
    expect(req.model).toBe("m1");
    expect(JSON.stringify(req)).not.toMatch(/key|authorization/i);
  });
  it("sends only the prompt when there is no context", () => {
    const req = buildRequest(
      provider("p1", "m1"),
      { ...opts, context: { noteId: null, text: "" } },
      "m1",
    );
    expect(req.messages[0]?.content).toBe("Summarize");
  });
  it("falls back to the provider's default size when the model's context is unknown", () => {
    const long = { ...opts, context: { noteId: null, text: "x".repeat(50_000) } };
    const plain = buildRequest(provider("p1", "m1"), long, "m1");
    expect(plain.params).toBeUndefined();
    expect(plain.maxTokens).toBeNull();
    expect(textOf(plain.messages[0]!.content)).toHaveLength(24_000);
  });
  it("applies the model's parameters and sizes the context by its context length", () => {
    const long = { ...opts, context: { noteId: null, text: "x".repeat(50_000) } };
    const req = buildRequest(provider("p1", "m1"), long, "m1", {
      contextLength: 8192,
      maxOutputTokens: 1000,
      temperature: 0.2,
    });
    expect(req.maxTokens).toBe(1000);
    expect(req.params).toEqual({ contextLength: 8192, maxOutputTokens: 1000, temperature: 0.2 });
    // 8192 tokens, less the answer (1000), the prompt and the chat overhead.
    const room = 8192 - 1000 - estimateTokens("\nSummarize") - 64;
    const text = textOf(req.messages[0]!.content);
    expect(estimateTokens(text)).toBeLessThanOrEqual(room);
    expect(estimateTokens(`${text}x`)).toBeGreaterThan(room);
  });
  it("sizes by the model's reported context, counting Korean as more tokens than English", () => {
    const ko = { ...opts, context: { noteId: null, text: "가나다라 ".repeat(20_000) } };
    const en = { ...opts, context: { noteId: null, text: "word ".repeat(40_000) } };
    const koText = textOf(
      buildRequest(provider("p1", "m1"), ko, "m1", {}, 32_768).messages[0]!.content,
    );
    const enText = textOf(
      buildRequest(provider("p1", "m1"), en, "m1", {}, 32_768).messages[0]!.content,
    );
    // Half the window is kept for the answer.
    expect(estimateTokens(koText)).toBeLessThanOrEqual(16_384);
    expect(koText.length).toBeGreaterThan(20_000);
    expect(enText.length).toBeGreaterThan(koText.length * 1.8);
  });
});

describe("withWebProvenance", () => {
  const result = (text: string, cited: boolean) => ({
    model: "m",
    text,
    thinking: "",
    stop: "end" as const,
    usage: null,
    web: {
      sources: [
        {
          url: "https://news.example.org/a",
          title: "News",
          snippet: "",
          via: "endpoint" as const,
          cited,
        },
      ],
      queries: ["q"],
      errors: [],
    },
  });
  it("keeps the pages a proposed note relies on as a source list", () => {
    const parse = withWebProvenance((r) => ({ kind: "new-note", title: "T", body: r.text }));
    expect(parse(result("It happened [web:1].", true))).toEqual({
      kind: "new-note",
      title: "T",
      body: "It happened [1].\n\nSources:\n- [1] News - https://news.example.org/a",
    });
    // Nothing cited: no source list, and nothing invented.
    expect(parse(result("Plain.", false))).toMatchObject({ body: "Plain." });
  });
  it("leaves other suggestions as the parser made them", () => {
    const parse = withWebProvenance(() => ({
      kind: "title",
      noteId: "n",
      base: "b",
      titles: ["x"],
    }));
    expect(parse(result("x", true))).toEqual({
      kind: "title",
      noteId: "n",
      base: "b",
      titles: ["x"],
    });
  });
});
