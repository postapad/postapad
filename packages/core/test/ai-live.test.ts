// Opt-in smoke test against a real OpenAI-compatible server or Ollama's native API. Never runs unless
// POSTAPAD_AI_LIVE_BASE is set. POSTAPAD_AI_LIVE_BASE is the base URL (including /v1 for an OpenAI-compatible
// server, without it for Ollama); POSTAPAD_AI_LIVE_MODELS is a comma-separated model list; POSTAPAD_AI_LIVE_KIND is
// `openai-compatible` (default) or `ollama`. Optional POSTAPAD_AI_LIVE_KEY. The transport is a minimal Node fetch.
import { describe, expect, it } from "vitest";
import {
  createOllamaProvider,
  createOpenAiCompatibleProvider,
  harnessBudgets,
  isAiError,
  runVaultHarness,
  type AbortSignalLike,
  type AiChatRequest,
  type AiHttpRequest,
  type AiHttpResponse,
  type AiProvider,
  type AiStreamEvent,
  type VaultReader,
} from "../src";

const base = process.env.POSTAPAD_AI_LIVE_BASE ?? "";
const models = (process.env.POSTAPAD_AI_LIVE_MODELS ?? "")
  .split(",")
  .map((m) => m.trim())
  .filter((m) => m !== "");
const liveKey = process.env.POSTAPAD_AI_LIVE_KEY ?? null;
const kind = process.env.POSTAPAD_AI_LIVE_KIND === "ollama" ? "ollama" : "openai-compatible";

// Core has no DOM lib: describe the few fetch members the test uses.
interface LiveResponse {
  status: number;
  headers: { forEach(cb: (value: string, name: string) => void): void };
  body: {
    getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }> };
  } | null;
}
declare const fetch: (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string | null; signal: unknown },
) => Promise<LiveResponse>;

declare const process: { env: Record<string, string | undefined> };

const SLOW = 15 * 60_000; // a cold large model can take minutes to produce its first token

async function nodeTransport(req: AiHttpRequest, signal: AbortSignalLike): Promise<AiHttpResponse> {
  const ctrl = new AbortController();
  const abort = (): void => ctrl.abort();
  if (signal.aborted) abort();
  signal.addEventListener("abort", abort);
  const res = await fetch(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body,
    signal: ctrl.signal,
  });
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });
  async function* body(): AsyncGenerator<string> {
    if (!res.body) return;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) return;
        yield dec.decode(part.value, { stream: true });
      }
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  return { status: res.status, headers, body: body() };
}

const provider = (): AiProvider =>
  (kind === "ollama" ? createOllamaProvider() : createOpenAiCompatibleProvider())(
    {
      id: "live",
      name: "live",
      kind,
      preset: null,
      baseUrl: base,
      model: null,
      rememberKey: false,
    },
    {
      transport: nodeTransport,
      keys: {
        has: () => Promise.resolve(liveKey !== null),
        set: () => Promise.resolve(),
        remove: () => Promise.resolve(),
        forRequest: () => Promise.resolve(liveKey),
      },
    },
  );

const request = (model: string, content: string, maxTokens: number): AiChatRequest => ({
  model,
  system: null,
  messages: [{ role: "user", content }],
  maxTokens,
  effort: null,
  stopSequences: [],
});

// A tiny in-memory vault for the harness check.
const VAULT = [
  {
    id: "01JLIVE0000000000000000001",
    title: "Trip plan",
    text: "# Trip plan\nWe fly to Lisbon on May 3.\nThe hotel costs 400 euros.\n[travel]",
  },
  {
    id: "01JLIVE0000000000000000002",
    title: "Groceries",
    text: "# Groceries\nMilk, bread, coffee.\n[home]",
  },
];
const liveVault: VaultReader = {
  search: (q, limit) => {
    const words = q.toLowerCase().split(/\s+/u).filter(Boolean);
    const hits = VAULT.filter((n) => words.some((w) => n.text.toLowerCase().includes(w)));
    return Promise.resolve(
      hits
        .slice(0, limit)
        .map((n) => ({ id: n.id, title: n.title, snippet: n.text.split("\n")[1] ?? "" })),
    );
  },
  readNote: (id) => Promise.resolve(VAULT.find((n) => n.id === id.toUpperCase()) ?? null),
  listLabels: () =>
    Promise.resolve([
      { name: "home", count: 1 },
      { name: "travel", count: 1 },
    ]),
  notesWithLabel: (label, limit) =>
    Promise.resolve(VAULT.filter((n) => n.text.includes(`[${label}]`)).slice(0, limit)),
};

// Citation-rate check: 6 synthetic notes, 12 questions. Recorded, not a gate.
const CITE_NOTES = [
  ["Trip plan", "We fly to Lisbon on May 3.\nThe hotel costs 400 euros."],
  ["Groceries", "Milk, bread, coffee.\nBuy oat milk on Saturday."],
  ["Project Atlas", "The Atlas launch date is June 12.\nOwner: Dana Kim."],
  ["Gym", "Gym sessions are Monday and Thursday at 7am.\nBring the blue towel."],
  ["Book list", "Read Dune next.\nThe library card expires in August."],
  ["Garden", "Plant tomatoes in April.\nThe watering can lives in the shed."],
].map(([title, body], i) => ({
  id: `01JLIVE00000000000000010${i}`,
  title: title!,
  text: `# ${title}\n${body}`,
}));
const CITE_QUESTIONS = [
  "When do we fly to Lisbon?",
  "How much does the hotel cost?",
  "What should I buy on Saturday?",
  "When is the Atlas launch?",
  "Who owns Project Atlas?",
  "Which days do I go to the gym?",
  "What do I bring to the gym?",
  "What should I read next?",
  "When does my library card expire?",
  "When should I plant tomatoes?",
  "Where is the watering can?",
  "What is in the groceries note?",
];
const citeVault: VaultReader = {
  search: (q, limit) => {
    const words = q
      .toLowerCase()
      .split(/[^a-z0-9]+/u)
      .filter((w) => w.length > 2);
    const hits = CITE_NOTES.filter((n) => words.some((w) => n.text.toLowerCase().includes(w)));
    return Promise.resolve(
      hits
        .slice(0, limit)
        .map((n) => ({ id: n.id, title: n.title, snippet: n.text.split("\n")[1] ?? "" })),
    );
  },
  readNote: (id) => Promise.resolve(CITE_NOTES.find((n) => n.id === id.toUpperCase()) ?? null),
  listLabels: () => Promise.resolve([]),
  notesWithLabel: () => Promise.resolve([]),
};

describe.skipIf(base === "" || kind !== "ollama")("live Ollama native API", () => {
  describe.each(models)("model %s", (model) => {
    it(
      "describes the model and loads it with the profile's context length",
      { timeout: SLOW },
      async () => {
        const p = provider();
        const d = await p.describeModel!(model, new AbortController().signal);
        console.log(
          `[live] ${model}: context ${String(d.contextLength)}, think ${JSON.stringify(d.thinkValues)}, defaults ${JSON.stringify(d.defaults)}`,
        );
        expect(d.contextLength).toBeGreaterThan(0);
        const req: AiChatRequest = {
          ...request(model, "Reply with one short friendly sentence.", 256),
          params: { contextLength: 8192, temperature: 0, keepAlive: "2m", seed: 1 },
        };
        const r = await p.chat(req, new AbortController().signal, () => undefined);
        expect(r.text.trim()).not.toBe("");
        // The running model reports the context it was loaded with.
        const ps = await nodeTransport(
          {
            providerId: "live",
            method: "GET",
            url: `${base.replace(/\/+$/, "")}/api/ps`,
            headers: {},
            body: null,
          },
          new AbortController().signal,
        );
        let text = "";
        for await (const c of ps.body) text += c;
        const running = (
          JSON.parse(text) as { models: { name: string; context_length?: number }[] }
        ).models;
        expect(running.find((m) => m.name === model)?.context_length).toBe(8192);
      },
    );
  });
});

describe.skipIf(base === "")(`live ${kind} server`, () => {
  it("lists the requested models", { timeout: SLOW }, async () => {
    const list = await provider().listModels(new AbortController().signal);
    const ids = list.map((m) => m.id);
    for (const m of models) expect(ids, `model ${m} is listed`).toContain(m);
  });

  describe.each(models)("model %s", (model) => {
    it("streams non-empty text and finishes with usage and a stop", { timeout: SLOW }, async () => {
      const events: AiStreamEvent[] = [];
      const started = Date.now();
      const first: { ms: number | null } = { ms: null };
      const result = await provider().chat(
        request(model, "Reply with one short friendly sentence.", 2048),
        new AbortController().signal,
        (e) => {
          if (first.ms === null && (e.type === "text" || e.type === "thinking"))
            first.ms = Date.now() - started;
          events.push(e);
        },
      );
      console.log(`[live] ${model}: first token after ${first.ms ?? -1} ms`);
      expect(result.text.trim()).not.toBe("");
      expect(result.text).not.toMatch(/<\/?think>/);
      expect(events[0]?.type).toBe("start");
      expect(events.at(-1)?.type).toBe("stop");
      expect(events.some((e) => e.type === "usage")).toBe(true);
    });

    it("ends with `aborted` and emits nothing after the abort", { timeout: SLOW }, async () => {
      const ctrl = new AbortController();
      const events: AiStreamEvent[] = [];
      let afterAbort = 0;
      const run = provider().chat(
        request(model, "Count from 1 to 500, one number per line.", 2048),
        ctrl.signal,
        (e) => {
          if (ctrl.signal.aborted) afterAbort++;
          events.push(e);
          if (!ctrl.signal.aborted && (e.type === "text" || e.type === "thinking")) ctrl.abort();
        },
      );
      const err = await run.then(
        () => null,
        (e: unknown) => e,
      );
      expect(isAiError(err) && err.kind).toBe("aborted");
      expect(afterAbort).toBe(0);
      const seen = events.length;
      await new Promise((r) => setTimeout(r, 1500));
      expect(events.length).toBe(seen);
    });

    it(
      "answers from a small vault with the harness, citing what it read",
      { timeout: SLOW },
      async () => {
        const p = provider();
        const r = await runVaultHarness({
          provider: p,
          model,
          settings: { enabled: true, explore: true },
          skill: { explore: true },
          instructions: "Answer the user's question from their notes.",
          question: "When do I fly to Lisbon, and how much is the hotel?",
          reader: liveVault,
          budgets: harnessBudgets({ kind: p.config.kind, inputChars: 24_000 }),
          signal: new AbortController().signal,
        });
        const steps = r.transcript.steps.map((s) => `${s.name}:${s.status}`).join(", ");
        const cites = r.citations.map((c) => c.status).join(", ");
        console.log(
          `[live] ${model}: harness turns ${r.usage.turns}, steps [${steps}], citations [${cites}], limit ${r.usage.limit ?? "none"}`,
        );
        console.log(`[live] ${model}: answer ${JSON.stringify(r.text.slice(0, 400))}`);
        expect(r.text.trim()).not.toBe("");
        expect(r.usage.toolCalls).toBeGreaterThan(0);
      },
    );

    it(
      "compares the full and compact harness styles on the small vault (recorded, not a gate)",
      { timeout: SLOW * 2 },
      async () => {
        const rate = async (style: "full" | "compact"): Promise<string> => {
          let verified = 0;
          let total = 0;
          let answered = 0;
          const runs = Number(process.env.POSTAPAD_AI_LIVE_RUNS ?? "5");
          for (let i = 0; i < runs; i++) {
            const p = provider();
            try {
              const r = await runVaultHarness({
                provider: p,
                model,
                settings: { enabled: true, explore: true },
                skill: { explore: true },
                instructions: "Answer the user's question from their notes.",
                question: "When do I fly to Lisbon, and how much is the hotel?",
                reader: liveVault,
                budgets: harnessBudgets({ kind: p.config.kind, inputChars: 24_000 }),
                style,
                signal: new AbortController().signal,
              });
              answered++;
              total += r.citations.length;
              verified += r.citations.filter((c) => c.status === "verified").length;
            } catch (e) {
              console.log(`[live] ${model} ${style} run ${i}: ${isAiError(e) ? e.kind : "error"}`);
            }
          }
          return `answered ${answered}/${runs}, citations verified ${verified}/${total}`;
        };
        console.log(`[live] ${model} full: ${await rate("full")}`);
        console.log(`[live] ${model} compact: ${await rate("compact")}`);
      },
    );

    it(
      "measures the citation rate over 12 questions (recorded, not a gate)",
      { timeout: SLOW * 14 },
      async () => {
        for (const style of (process.env.POSTAPAD_AI_LIVE_STYLES ?? "compact").split(",") as (
          "compact" | "full"
        )[]) {
          let answered = 0;
          let questionsCited = 0;
          let verified = 0;
          let quoted = 0;
          let total = 0;
          for (const question of CITE_QUESTIONS) {
            const p = provider();
            try {
              const r = await runVaultHarness({
                provider: p,
                model,
                settings: { enabled: true, explore: true },
                skill: { explore: true },
                instructions: "Answer the user's question from their notes.",
                question,
                reader: citeVault,
                budgets: harnessBudgets({ kind: p.config.kind, inputChars: 24_000 }),
                style,
                signal: new AbortController().signal,
              });
              answered++;
              total += r.citations.length;
              const ok = r.citations.filter((c) => c.status === "verified").length;
              verified += ok;
              quoted += r.citations.filter(
                (c) => c.status === "verified" && c.quote !== null,
              ).length;
              if (ok > 0) questionsCited++;
            } catch (e) {
              console.log(`[cite] ${model} ${style}: ${isAiError(e) ? e.kind : "error"}`);
            }
          }
          console.log(
            `[cite] ${model} ${style}: answered ${answered}/12, with a verified citation ${questionsCited}/12, citations verified ${verified}/${total}, of those with a quote ${quoted}`,
          );
        }
      },
    );

    it("keeps reasoning out of the text", { timeout: SLOW }, async () => {
      const result = await provider().chat(
        request(model, "What is 17 times 23? Think it through, then answer briefly.", 4096),
        new AbortController().signal,
        () => undefined,
      );
      expect(result.text).not.toMatch(/<\/?think>/);
      expect(result.text.trim()).not.toBe("");
      console.log(`[live] ${model}: reasoning chars ${result.thinking.length}`);
    });
  });
});
