// The skills' answers through a real job store with the fake transport: a good answer becomes a suggestion, a
// malformed one fails the job as bad-response and never leaves a partial edit.
import { describe, expect, it } from "vitest";
import {
  createFakeTransport,
  newAiSettings,
  parseFindLinks,
  parseOrganize,
  parseRestyle,
  sseText,
  type AiSettings,
  type AiSuggestionParser,
} from "@postapad/core";
import { createAiRuntime } from "../runtime";

const A = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
const B = "01JFD3Q8ZK7W2N5V9XGMRT4B6D";
const ai: AiSettings = {
  ...newAiSettings(),
  enabled: true,
  providers: [
    {
      id: "p",
      name: "p",
      kind: "openai-compatible",
      preset: null,
      baseUrl: "https://api.example.com/v1",
      model: "m",
      rememberKey: false,
    },
  ],
};
const secrets = {
  has: () => Promise.resolve(false),
  get: () => Promise.resolve(null),
  set: () => Promise.resolve(),
  remove: () => Promise.resolve(),
};
const answer = (text: string) =>
  sseText([
    { data: { choices: [{ delta: { content: text } }] } },
    { data: { choices: [{ delta: {}, finish_reason: "stop" }] } },
    { data: "[DONE]" },
  ]);

async function run(text: string, toSuggestion: AiSuggestionParser) {
  const fake = createFakeTransport([{ chunks: answer(text) }]);
  const rt = createAiRuntime({
    settings: () => ai,
    platform: { kind: "web", secrets },
    transport: fake.transport,
    retry: { sleep: () => Promise.resolve(), random: () => 0 },
  })!;
  const job = rt.jobs.enqueue({
    skillId: "x",
    providerId: "p",
    model: "m",
    noteId: A,
    request: {
      model: "m",
      system: null,
      messages: [{ role: "user", content: "go" }],
      maxTokens: 100,
      effort: null,
      stopSequences: [],
    },
    toSuggestion,
  });
  await rt.jobs.idle();
  return rt.jobs.getJobs().find((j) => j.id === job.id)!;
}

describe("skill answers through the job store", () => {
  const organize: AiSuggestionParser = (r) =>
    parseOrganize(r, { noteId: A, currentLabels: [], groups: ["G"], currentGroup: "" });
  it("organize: a card on a good answer, bad-response on prose", async () => {
    const ok = await run('{"add":["plan"],"remove":[],"group":"G"}', organize);
    expect(ok.state).toBe("done");
    expect(ok.suggestion).toMatchObject({ kind: "labels", add: ["plan"], move: "G" });
    const bad = await run("I would add the label plan.", organize);
    expect(bad.state).toBe("error");
    expect(bad.error?.kind).toBe("bad-response");
    expect(bad.suggestion).toBeNull();
  });
  it("restyle: one text edit, never a partial one", async () => {
    const note = `---\nid: ${A}\n---\n* a\n`;
    const parse: AiSuggestionParser = (r) =>
      parseRestyle(r, { noteText: note, noteId: A, from: 0, to: 3 });
    const ok = await run("- a", parse);
    expect(ok.suggestion).toMatchObject({ kind: "text-edit", edits: [{ insert: "- a" }] });
    const bad = await run("   ", parse);
    expect(bad.state).toBe("error");
    expect(bad.suggestion).toBeNull();
  });
  it("find-links: link cards, bad-response on a broken object", async () => {
    const parse: AiSuggestionParser = (r) =>
      parseFindLinks(r, { noteId: A, allowed: new Set([B]), linked: new Set(), body: "x" });
    const ok = await run(`{"links":[{"to":"${B}","anchor":"","reason":"r"}]}`, parse);
    expect(ok.suggestion?.kind).toBe("links");
    const bad = await run('{"links":[{"to":"', parse);
    expect(bad.error?.kind).toBe("bad-response");
  });
});
