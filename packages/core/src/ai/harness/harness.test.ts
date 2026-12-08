import { describe, expect, it } from "vitest";
import { createFakeTransport, sseText } from "../adapters/fake-transport";
import { createOpenAiCompatibleProvider } from "../adapters/openai-compatible";
import { AiError } from "../errors";
import type {
  AiChatRequest,
  AiChatResult,
  AiProvider,
  AiProviderConfig,
  AiToolCall,
} from "../types";
import { harnessBudgets, HARNESS_DEFAULT_BUDGETS } from "./budgets";
import { normalizeQuote, parseCitations, verifyCitations } from "./cite";
import { harnessAllowed, runVaultHarness, type HarnessRunInput } from "./loop";
import { VaultToolSession } from "./tools";
import type { HarnessBudgets, HarnessEvent, VaultReader } from "./types";

// ---------------------------------------------------------------------------------------------------------------
// Fixtures

const ID_A = "01HZZZZZZZZZZZZZZZZZZZZZZA";
const ID_B = "01HZZZZZZZZZZZZZZZZZZZZZZB";
const NOTES: Record<string, { title: string; text: string; labels: string[] }> = {
  [ID_A]: {
    title: "Trip plan",
    text: `---\nid: ${ID_A}\ntitle: Trip plan\n---\n# Trip\nWe fly to Lisbon on May 3.\n\n## Budget\nHotel  costs 400 euros.\n[travel]`,
    labels: ["travel"],
  },
  [ID_B]: {
    title: "Groceries",
    text: "Milk\nBread\n[home] [travel]",
    labels: ["home", "travel"],
  },
};

function fakeReader(fail = false): VaultReader & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    search: (q, limit) => {
      calls.push(`search:${q}:${limit}`);
      if (fail) return Promise.reject(new Error("disk gone"));
      const hits = Object.entries(NOTES)
        .filter(([, n]) => n.text.toLowerCase().includes(q.toLowerCase()))
        .map(([id, n]) => ({
          id,
          title: n.title,
          snippet: n.text.split("\n").find((l) => l.toLowerCase().includes(q.toLowerCase())) ?? "",
        }));
      return Promise.resolve(hits.slice(0, limit));
    },
    readNote: (id) => {
      calls.push(`read:${id}`);
      const n = NOTES[id.toUpperCase()];
      return Promise.resolve(n ? { id: id.toUpperCase(), title: n.title, text: n.text } : null);
    },
    listLabels: () => {
      calls.push("labels");
      return Promise.resolve([
        { name: "home", count: 1 },
        { name: "travel", count: 2 },
      ]);
    },
    notesWithLabel: (label, limit) => {
      calls.push(`label:${label}`);
      return Promise.resolve(
        Object.entries(NOTES)
          .filter(([, n]) => n.labels.includes(label))
          .map(([id, n]) => ({ id, title: n.title }))
          .slice(0, limit),
      );
    },
  };
}

const config = (kind: AiProviderConfig["kind"] = "anthropic"): AiProviderConfig => ({
  id: "p",
  name: "P",
  kind,
  preset: null,
  baseUrl: "https://x.test",
  model: "m",
  rememberKey: false,
});

type Turn = Partial<AiChatResult> & { calls?: [string, Record<string, unknown> | null][] };

/** A provider that answers each request with the next scripted turn and records the requests. */
function scripted(turns: Turn[], kind: AiProviderConfig["kind"] = "anthropic") {
  const requests: AiChatRequest[] = [];
  let callN = 0;
  const provider: AiProvider = {
    config: config(kind),
    listModels: () => Promise.resolve([]),
    chat: (req, signal, onEvent) => {
      requests.push(structuredClone(req));
      const t = turns[requests.length - 1];
      if (!t) return Promise.reject(new Error("no scripted turn"));
      if (signal.aborted) return Promise.reject(new AiError("aborted", "Cancelled"));
      const toolCalls: AiToolCall[] = (t.calls ?? []).map(([name, input]) => ({
        id: `c${callN++}`,
        name,
        input,
      }));
      onEvent({ type: "text", text: t.text ?? "" });
      return Promise.resolve({
        model: "m",
        text: t.text ?? "",
        thinking: t.thinking ?? "",
        stop: t.stop ?? (toolCalls.length > 0 ? "tool-use" : "end"),
        usage: t.usage ?? { inputTokens: 10, outputTokens: 5 },
        toolCalls,
        ...(t.replay !== undefined ? { replay: t.replay } : {}),
        ...(t.web ? { web: t.web } : {}),
      });
    },
  };
  return { provider, requests };
}

const on = { enabled: true, explore: true };
const budgets = (o: Partial<HarnessBudgets> = {}): HarnessBudgets => ({
  ...harnessBudgets({ kind: "anthropic", inputChars: 400_000 }),
  ...o,
});
const input = (provider: AiProvider, o: Partial<HarnessRunInput> = {}): HarnessRunInput => ({
  provider,
  model: "m",
  settings: on,
  skill: { explore: true },
  instructions: "Answer questions about the user's notes.",
  question: "When do I fly?",
  reader: fakeReader(),
  budgets: budgets(),
  signal: new AbortController().signal,
  ...o,
});
const sig = (): AbortSignal => new AbortController().signal;

// ---------------------------------------------------------------------------------------------------------------

describe("harness budgets", () => {
  it("uses per-adapter defaults, sizes reading to the input room and clamps overrides", () => {
    expect(harnessBudgets({ kind: "anthropic", inputChars: 400_000 })).toEqual(
      HARNESS_DEFAULT_BUDGETS.anthropic,
    );
    const local = harnessBudgets({ kind: "openai-compatible", inputChars: 24_000 });
    expect(local.maxTurns).toBe(6);
    expect(local.maxReadChars).toBe(14_400);
    expect(local.maxCharsPerRead).toBe(6_000);
    const o = harnessBudgets(
      { kind: "anthropic", inputChars: 400_000 },
      {
        maxTurns: 99,
        maxToolCalls: 2,
        maxCallsPerTurn: 6,
        maxReadChars: "lots",
        maxCharsPerRead: 1e9,
      },
    );
    expect(o.maxTurns).toBe(20);
    expect(o.maxCallsPerTurn).toBe(2); // never more than the run allows
    expect(o.maxReadChars).toBe(60_000);
    expect(o.maxCharsPerRead).toBe(60_000); // never more than the whole reading budget
  });

  it("lets a local model with a large context read more, while Claude stays at its default ceiling", () => {
    const big = harnessBudgets({ kind: "ollama", inputChars: 100_000 });
    expect(big.maxReadChars).toBe(60_000);
    expect(big.maxCharsPerRead).toBe(15_000);
    expect(big.maxTotalTokens).toBeGreaterThanOrEqual(Math.ceil(60_000 / 1.75) * 6);
    const claude = harnessBudgets({ kind: "anthropic", inputChars: 2_000_000 });
    expect(claude.maxReadChars).toBe(HARNESS_DEFAULT_BUDGETS.anthropic.maxReadChars);
    expect(claude.maxTotalTokens).toBe(HARNESS_DEFAULT_BUDGETS.anthropic.maxTotalTokens);
  });
});

describe("citations", () => {
  it("parses ids and optional quotes with their offsets", () => {
    const t = `Fly on May 3 [cite:${ID_A} "We fly to Lisbon on May 3."] and [cite: ${ID_B}].`;
    const c = parseCitations(t);
    expect(c.map((x) => [x.noteId, x.quote])).toEqual([
      [ID_A, "We fly to Lisbon on May 3."],
      [ID_B, null],
    ]);
    expect(t.slice(c[1]!.from, c[1]!.to)).toBe(`[cite: ${ID_B}]`);
    expect(parseCitations("[cite:]  [cite:a b]")).toEqual([]);
    expect(parseCitations(`[cite:${ID_A} “curly”]`)[0]!.quote).toBe("curly");
  });

  it("normalizes whitespace, typographic quotes and ellipses", () => {
    expect(normalizeQuote("…  Hotel\n costs “400” – euros...")).toBe('Hotel costs "400" - euros');
  });

  it("verifies only notes that were shown, and quotes inside the shown text", () => {
    const seen = (id: string) =>
      id === ID_A
        ? { title: "Trip plan", shownText: "Hotel  costs 400 euros.\n\u0000\nMilk" }
        : undefined;
    const c = verifyCitations(
      `[cite:${ID_A} "Hotel costs 400"] [cite:${ID_A} "costs 500"] [cite:${ID_B}] [cite:${ID_A}] [cite:${ID_A} "euros. Milk"]`,
      seen,
    );
    expect(c.map((x) => x.status)).toEqual([
      "verified",
      "quote-not-found",
      "not-read",
      "verified",
      "quote-not-found", // never across two separately shown parts
    ]);
    expect(c[0]!.title).toBe("Trip plan");
    expect(c[2]!.title).toBeNull();
  });

  it("accepts a quote written right after the tag only when it is the note's own words", () => {
    const seen = (id: string) =>
      id === ID_A ? { title: "Trip plan", shownText: "We fly to Lisbon on May 3." } : undefined;
    const c = verifyCitations(
      `Fly May 3 [cite:${ID_A}] "fly to Lisbon on May 3". Other [cite:${ID_A}] "invented words".`,
      seen,
    );
    expect(c[0]!.quote).toBe("fly to Lisbon on May 3");
    expect(c[0]!.status).toBe("verified");
    expect(c[1]!.quote).toBeNull();
    const c2 = verifyCitations(`[cite:${ID_A}] "fly to Lisbon on May 3"`, (id) =>
      id === ID_A ? { title: "T", shownText: "Different text" } : undefined,
    );
    expect(c2[0]!.quote).toBeNull();
  });

  it("never lets a trailing quote swallow the next citation tag", () => {
    const seen = (id: string) =>
      id === ID_A || id === ID_B ? { title: "T", shownText: "foo [cite:x] bar" } : undefined;
    const c = verifyCitations(`[cite:${ID_A}] "foo [cite:${ID_B}] bar"`, seen);
    expect(c[0]!.quote).toBeNull();
    expect(c[0]!.to).toBeLessThanOrEqual(c[1]!.from);
  });
});

describe("vault tool session", () => {
  it("searches, reads body lines (frontmatter hidden) and outlines with body line numbers", async () => {
    const s = new VaultToolSession(fakeReader(), 10_000, 5_000);
    const found = await s.run("search_notes", { query: "lisbon" }, sig());
    expect(found).toMatchObject({ isError: false });
    expect(found.content).toContain(`- ${ID_A} | Trip plan | We fly to Lisbon on May 3.`);
    const ol = await s.run("outline", { id: ID_A.toLowerCase() }, sig());
    expect(ol.content).toContain("- line 1: # Trip");
    expect(ol.content).toContain("- line 4: ## Budget");
    expect(s.seen(ID_A)).toBeUndefined(); // an outline is not a read
    const r = await s.run("read_note", { id: ID_A, from_line: "4", to_line: 5 }, sig());
    expect(r.content).toBe(
      `Note ${ID_A}: Trip plan\nLines 4-5 of 6\n---\n## Budget\nHotel  costs 400 euros.`,
    );
    expect(s.seen(ID_A.toLowerCase())?.shownText).toBe("## Budget\nHotel  costs 400 euros.");
    expect(r.content).not.toContain("title:");
  });

  it("answers bad calls with errors and keeps listings deterministic", async () => {
    const s = new VaultToolSession(fakeReader(), 10_000, 5_000);
    expect((await s.run("write_note", {}, sig())).isError).toBe(true);
    expect((await s.run("read_note", null, sig())).content).toMatch(/JSON object/);
    expect((await s.run("read_note", { id: 5 }, sig())).content).toMatch(/"id" must be a text/);
    expect((await s.run("read_note", { id: ID_A, extra: 1 }, sig())).content).toMatch(
      /Unknown field/,
    );
    expect((await s.run("read_note", { id: "nope" }, sig())).content).toMatch(/No note/);
    expect((await s.run("read_note", { id: ID_A, from_line: 99 }, sig())).content).toMatch(
      /past the end/,
    );
    const labels = await s.run("list_labels", {}, sig());
    expect(labels.content).toBe("2 label(s):\n- travel (2)\n- home (1)");
    const tagged = await s.run("notes_with_label", { label: "[travel]" }, sig());
    expect(tagged.content).toContain(`- ${ID_B} | Groceries`);
    const broken = new VaultToolSession(fakeReader(true), 10_000, 5_000);
    expect(await broken.run("search_notes", { query: "x" }, sig())).toEqual({
      content: "The vault could not be read: disk gone",
      isError: true,
      chars: 0,
    });
  });

  it("cuts reads at the per-read cap and the run budget, and records only what was shown", async () => {
    const s = new VaultToolSession(fakeReader(), 40, 30);
    const r = await s.run("read_note", { id: ID_A }, sig());
    // "# Trip\nWe fly to Lisbon on May 3." is 33 chars > 30: only the first line fits.
    expect(r.content).toContain(
      "Lines 1-1 of 6 (cut at the reading limit; continue with from_line=2)",
    );
    expect(s.readChars).toBe(6);
    const r2 = await s.run("read_note", { id: ID_A, from_line: 2, to_line: 2 }, sig());
    expect(r2.content).toContain("Lines 2-2 of 6");
    expect(s.readLeft).toBe(40 - 6 - 26);
    // 8 chars left: a long line is shown only partly, and only that part is citable.
    const r3 = await s.run("read_note", { id: ID_A, from_line: 5 }, sig());
    expect(r3.content.endsWith("\nHotel  c")).toBe(true);
    expect(s.seen(ID_A)?.shownText).toBe("# Trip\nWe fly to Lisbon on May 3.\n\u0000\nHotel  c");
    expect((await s.run("search_notes", { query: "x" }, sig())).content).toMatch(
      /budget is used up/,
    );
  });
});

describe("runVaultHarness", () => {
  it("is off unless AI, exploration and the skill all allow it, and never for the agy CLI", async () => {
    const { provider } = scripted([]);
    expect(harnessAllowed(on, { explore: true }, provider)).toBe(true);
    expect(harnessAllowed({ enabled: true, explore: false }, { explore: true }, provider)).toBe(
      false,
    );
    expect(harnessAllowed(on, { explore: false }, provider)).toBe(false);
    const cli = scripted([], "agy-cli").provider;
    expect(harnessAllowed(on, { explore: true }, cli)).toBe(false);
    await expect(
      runVaultHarness(input(provider, { settings: { enabled: true, explore: false } })),
    ).rejects.toMatchObject({ kind: "config" });
    await expect(runVaultHarness(input(cli))).rejects.toMatchObject({ kind: "unsupported" });
  });

  it("uses the compact rules and tools and puts the model's instructions last", async () => {
    const { provider, requests } = scripted([{ text: "No idea." }], "ollama");
    await runVaultHarness(
      input(provider, { style: "compact", modelInstructions: "Quote exactly." }),
    );
    const req = requests[0]!;
    expect(req.tools?.map((x) => x.name)).toEqual(["search_notes", "read_note"]);
    expect(req.system).toContain('[cite:NOTE_ID "meeting on Friday at 10"]');
    expect(req.system?.endsWith("Instructions for this model:\nQuote exactly.")).toBe(true);
    expect(harnessAllowed(on, { explore: true }, provider, { tools: "off" })).toBe(false);
  });

  it("runs model and tools in order, then verifies the answer's citations", async () => {
    const { provider, requests } = scripted([
      { text: "Searching.", calls: [["search_notes", { query: "fly" }]], replay: ["opaque"] },
      {
        calls: [
          ["read_note", { id: ID_A, to_line: 2 }],
          ["outline", { id: ID_B }],
        ],
      },
      {
        text: `You fly on May 3 [cite:${ID_A} "We fly to Lisbon on May 3."]; hotel [cite:${ID_A} "costs 400"]; milk [cite:${ID_B}].`,
        thinking: "done",
      },
    ]);
    const events: HarnessEvent[] = [];
    const r = await runVaultHarness(input(provider, { onEvent: (e) => events.push(e) }));
    expect(r.citations.map((c) => c.status)).toEqual(["verified", "quote-not-found", "not-read"]);
    expect(r.stop).toBe("end");
    expect(r.thinking).toBe("done");
    expect(r.usage).toMatchObject({
      turns: 3,
      toolCalls: 3,
      limit: null,
      inputTokens: 30,
      outputTokens: 15,
    });
    expect(requests).toHaveLength(3);
    expect(requests.every((q) => q.toolChoice === "auto" && q.tools?.length === 5)).toBe(true);
    expect(requests[0]!.system).toMatch(
      /^Answer questions about the user's notes\.\n\nYou can explore/,
    );
    // Each request is the previous conversation plus the new turn (append-only), replay kept.
    expect(requests[1]!.messages[1]).toMatchObject({
      role: "assistant",
      content: "Searching.",
      replay: ["opaque"],
    });
    expect(requests[2]!.messages.slice(0, 3)).toEqual(requests[1]!.messages);
    const results = requests[2]!.messages[4]!;
    expect(results.toolResults?.map((x) => x.callId)).toEqual(["c1", "c2"]);
    expect(results.content).toBe("");
    expect(r.transcript.messages).toHaveLength(6); // the final answer included
    expect(r.transcript.steps.map((s) => [s.name, s.status])).toEqual([
      ["search_notes", "ok"],
      ["read_note", "ok"],
      ["outline", "ok"],
    ]);
    expect(events.filter((e) => e.type !== "stream").map((e) => e.type)).toEqual([
      "turn",
      "tool",
      "turn",
      "tool",
      "tool",
      "turn",
    ]);
  });

  it("answers repeated calls and calls over the per-turn limit without running them", async () => {
    const reader = fakeReader();
    const { provider, requests } = scripted([
      {
        calls: [
          ["list_labels", {}],
          ["list_labels", {}],
          ["search_notes", { query: "a" }],
        ],
      },
      { text: "No idea." },
    ]);
    const r = await runVaultHarness(
      input(provider, { reader, budgets: budgets({ maxCallsPerTurn: 2 }) }),
    );
    expect(reader.calls).toEqual(["labels"]);
    expect(r.transcript.steps.map((s) => s.status)).toEqual(["ok", "repeated", "not-run"]);
    expect(requests[1]!.messages[2]!.toolResults).toHaveLength(3); // every call gets exactly one result
  });

  it("withholds tools on the last turn and says why in the same message as the results", async () => {
    const { provider, requests } = scripted([
      { calls: [["search_notes", { query: "fly" }]] },
      { calls: [["read_note", { id: ID_A }]] },
      { text: `May 3 [cite:${ID_A}]` },
    ]);
    const r = await runVaultHarness(input(provider, { budgets: budgets({ maxTurns: 3 }) }));
    expect(requests.map((q) => q.toolChoice)).toEqual(["auto", "auto", "none"]);
    expect(requests[2]!.tools).toHaveLength(5); // still defined: the history holds tool calls
    const last = requests[2]!.messages[4]!;
    expect(last.toolResults).toHaveLength(1);
    expect(last.content).toMatch(/number of tool rounds is used up/);
    expect(r.usage.limit).toBe("turns");
    expect(r.citations[0]!.status).toBe("verified");
  });

  it("ends the tool phase when the call, reading or token budget runs out", async () => {
    const run = async (b: Partial<HarnessBudgets>, usage = { inputTokens: 1, outputTokens: 1 }) => {
      const s = scripted([
        {
          calls: [
            ["read_note", { id: ID_A }],
            ["read_note", { id: ID_B }],
          ],
          usage,
        },
        { text: "Done." },
      ]);
      const r = await runVaultHarness(input(s.provider, { budgets: budgets(b) }));
      return { r, req: s.requests[1]! };
    };
    const calls = await run({ maxToolCalls: 1 });
    expect(calls.r.usage.limit).toBe("tool-calls");
    expect(calls.r.transcript.steps.map((s) => s.status)).toEqual(["ok", "not-run"]);
    expect(calls.req.toolChoice).toBe("none");
    expect((await run({ maxReadChars: 6 })).r.usage.limit).toBe("read-chars");
    const tokens = await run({ maxTotalTokens: 100 }, { inputTokens: 90, outputTokens: 20 });
    expect(tokens.r.usage.limit).toBe("tokens");
  });

  it("keeps text written alongside late tool calls, and fails a run with no answer", async () => {
    const late = scripted([
      { calls: [["list_labels", {}]] },
      { text: "Partial.", calls: [["list_labels", {}]] },
    ]);
    const r = await runVaultHarness(input(late.provider, { budgets: budgets({ maxTurns: 2 }) }));
    expect(r.text).toBe("Partial.");
    const mute = scripted([{ calls: [["list_labels", {}]] }, { calls: [["list_labels", {}]] }]);
    await expect(
      runVaultHarness(input(mute.provider, { budgets: budgets({ maxTurns: 2 }) })),
    ).rejects.toMatchObject({
      kind: "bad-response",
    });
    const empty = scripted([{ text: "  " }]);
    await expect(runVaultHarness(input(empty.provider))).rejects.toThrow(/no answer/);
    const cut = scripted([{ stop: "max-tokens", calls: [["list_labels", {}]] }]);
    await expect(runVaultHarness(input(cut.provider))).rejects.toThrow(/cut off/);
    const long = scripted([{ text: "Half an ans", stop: "max-tokens" }]);
    expect((await runVaultHarness(input(long.provider))).stop).toBe("max-tokens");
  });

  it("stops with an abort error when cancelled between steps", async () => {
    const ctrl = new AbortController();
    const reader = fakeReader();
    const inner = fakeReader();
    reader.search = (q, l, s) => {
      reader.calls.push(`search:${q}:${l}`);
      ctrl.abort();
      return inner.search(q, l, s);
    };
    const { provider, requests } = scripted([
      {
        calls: [
          ["search_notes", { query: "fly" }],
          ["list_labels", {}],
        ],
      },
      { text: "never" },
    ]);
    await expect(
      runVaultHarness(input(provider, { reader, signal: ctrl.signal })),
    ).rejects.toMatchObject({
      kind: "aborted",
    });
    expect(requests).toHaveLength(1);
    expect(reader.calls).toEqual(["search:fly:8"]);
  });

  it("works end to end through the OpenAI-compatible adapter (fake transport)", async () => {
    const chunk = (delta: object, finish: string | null = null) => ({
      data: { model: "m", choices: [{ index: 0, delta, finish_reason: finish }] },
    });
    const t = createFakeTransport([
      {
        chunks: sseText([
          chunk({
            tool_calls: [
              {
                index: 0,
                id: "x1",
                function: { name: "read_note", arguments: `{"id":"${ID_B}"}` },
              },
            ],
          }),
          chunk({}, "tool_calls"),
          { data: "[DONE]" },
        ]),
      },
      {
        chunks: sseText([
          chunk({ content: `Milk and bread [cite:${ID_B} "Bread"].` }, "stop"),
          { data: "[DONE]" },
        ]),
      },
    ]);
    const provider = createOpenAiCompatibleProvider({ now: () => 0 })(config("openai-compatible"), {
      transport: t.transport,
      keys: {
        has: () => Promise.resolve(true),
        set: () => Promise.resolve(),
        remove: () => Promise.resolve(),
        forRequest: () => Promise.resolve("sk-secret-key-value-0001"),
      },
    });
    const r = await runVaultHarness(
      input(provider, {
        budgets: harnessBudgets({ kind: "openai-compatible", inputChars: 24_000 }),
      }),
    );
    expect(r.citations).toMatchObject([{ noteId: ID_B, status: "verified", title: "Groceries" }]);
    const second = JSON.parse(t.requests[1]!.body!) as { messages: { role: string }[] };
    expect(second.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(JSON.stringify(r.transcript)).not.toContain("sk-secret");
  });
});

describe("model parameters in the harness", () => {
  it("applies the profile to every turn, with the output limit from the budgets", async () => {
    const { provider, requests } = scripted(
      [{ calls: [["search_notes", { query: "fly" }]] }, { text: "No notes say." }],
      "ollama",
    );
    await runVaultHarness(
      input(provider, {
        budgets: budgets({ maxOutputTokens: 2000 }),
        params: { temperature: 0.1, contextLength: 16384, maxOutputTokens: 999, stop: ["###"] },
      }),
    );
    expect(requests).toHaveLength(2);
    for (const q of requests) {
      expect(q.maxTokens).toBe(2000);
      expect(q.stopSequences).toEqual(["###"]);
      expect(q.params).toMatchObject({ temperature: 0.1, contextLength: 16384 });
    }
  });

  it("gives Ollama the same budgets as other local servers", () => {
    expect(harnessBudgets({ kind: "ollama", inputChars: 24_000 })).toEqual(
      harnessBudgets({ kind: "openai-compatible", inputChars: 24_000 }),
    );
  });
});

describe("conversation history and attached notes", () => {
  it("puts earlier turns before the question and counts attached notes as read", async () => {
    const { provider, requests } = scripted([
      { text: `The code is blue [cite:${ID_B} "Milk"] and [cite:${ID_B} "Beer"] [cite:${ID_A}].` },
    ]);
    const r = await runVaultHarness(
      input(provider, {
        question: "and now?",
        history: [
          { role: "user", content: "first" },
          { role: "assistant", content: "second" },
        ],
        preseen: [{ id: ID_B, title: "Groceries", text: "Milk\nBread" }],
      }),
    );
    expect(requests[0]!.messages.map((m) => [m.role, m.content])).toEqual([
      ["user", "first"],
      ["assistant", "second"],
      ["user", "and now?"],
    ]);
    expect(r.citations.map((c) => c.status)).toEqual(["verified", "quote-not-found", "not-read"]);
    expect(r.usage.readChars).toBe(0);
  });

  it("behaves as before without history or attached notes", async () => {
    const { provider, requests } = scripted([{ text: "Hi." }]);
    await runVaultHarness(input(provider));
    expect(requests[0]!.messages).toEqual([{ role: "user", content: "When do I fly?" }]);
  });
});

describe("harness web search", () => {
  const searcher = {
    search: (): Promise<{ url: string; title: string; snippet: string }[]> =>
      Promise.resolve([{ url: "https://a.test/", title: "A", snippet: "fact" }]),
  };

  it("runs a web-only loop without any vault tool and reports the sources", async () => {
    const { provider, requests } = scripted(
      [{ calls: [["web_search", { query: "lisbon" }]] }, { text: "It is sunny [web:1]." }],
      "ollama",
    );
    const res = await runVaultHarness(
      input(provider, {
        settings: { enabled: true, explore: false },
        web: { endpoint: { searcher, maxSearches: 2 } },
        reader: fakeReader(),
      }),
    );
    expect(requests[0]!.tools?.map((t) => t.name)).toEqual(["web_search"]);
    expect(requests[0]!.system).not.toContain("search_notes");
    expect(res.web?.queries).toEqual(["lisbon"]);
    expect(res.web?.sources).toEqual([
      { url: "https://a.test/", title: "A", snippet: "fact", via: "endpoint", cited: true },
    ]);
    expect(res.citations).toEqual([]);
  });

  it("asks before the query is searched", async () => {
    const asked: string[] = [];
    let searched = 0;
    const { provider } = scripted(
      [{ calls: [["web_search", { query: "q1" }]] }, { text: "ok" }],
      "ollama",
    );
    const res = await runVaultHarness(
      input(provider, {
        settings: { enabled: true, explore: false },
        web: {
          endpoint: {
            searcher: { search: () => (searched++, Promise.resolve([])) },
            maxSearches: 2,
            ask: (q) => (asked.push(q), Promise.resolve(null)),
          },
        },
      }),
    );
    expect(asked).toEqual(["q1"]);
    expect(searched).toBe(0);
    expect(res.web?.queries).toEqual([]);
  });

  it("leaves the search tool out when each query must be confirmed and nothing can ask", async () => {
    let searched = 0;
    const endpoint = {
      searcher: { search: () => (searched++, Promise.resolve([])) },
      maxSearches: 2,
      askRequired: true,
    };
    const web = scripted([{ text: "no tools" }], "ollama");
    await expect(
      runVaultHarness(
        input(web.provider, { settings: { enabled: true, explore: false }, web: { endpoint } }),
      ),
    ).rejects.toMatchObject({ kind: "config" });
    const both = scripted([{ calls: [["web_search", { query: "q" }]] }, { text: "ok" }], "ollama");
    await runVaultHarness(input(both.provider, { web: { endpoint } }));
    expect(both.requests[0]!.tools?.map((t) => t.name)).not.toContain("web_search");
    expect(searched).toBe(0);
  });

  it("sets the native tool on every request and merges its sources", async () => {
    const { provider, requests } = scripted([
      {
        text: "Done.",
        web: {
          sources: [
            { url: "https://n.test/", title: "N", snippet: "q", via: "native", cited: true },
          ],
          queries: ["x"],
          errors: [],
        },
      },
    ]);
    const res = await runVaultHarness(input(provider, { web: { native: { maxUses: 2 } } }));
    expect(requests[0]!.webSearch).toEqual({ maxUses: 2 });
    expect(res.web?.sources[0]!.url).toBe("https://n.test/");
  });

  it("refuses a run with neither exploring nor web search", async () => {
    const { provider } = scripted([{ text: "x" }]);
    await expect(
      runVaultHarness(input(provider, { settings: { enabled: true, explore: false } })),
    ).rejects.toThrow(AiError);
  });
});
