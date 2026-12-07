import { describe, expect, it } from "vitest";
import {
  chainProblem,
  chainProblems,
  parseCheckAnswer,
  runChain,
  resolveChain,
  type StageOutcome,
  type StageRun,
} from "./skill-chain";
import type { AiSkillDef } from "./types";

const def = (id: string, over: Partial<AiSkillDef> = {}): AiSkillDef => ({
  id,
  name: id,
  description: "",
  input: "previous",
  output: "edit",
  explore: false,
  then: [],
  role: "transform",
  retry: 0,
  prompt: "p",
  ...over,
});
const head = (then: string[], over: Partial<AiSkillDef> = {}): AiSkillDef =>
  def("head", { input: "selection", then, ...over });

const lookup = (...skills: AiSkillDef[]) => {
  const m = new Map(skills.map((s) => [s.id, s]));
  return (id: string) => m.get(id);
};

describe("chain resolution", () => {
  it("accepts a draft, check, translate chain and keeps the order", () => {
    const h = head(["check", "tr"]);
    const r = resolveChain(lookup(h, def("check", { role: "check" }), def("tr")), h);
    expect(r.ok && r.stages.map((s) => s.id)).toEqual(["head", "check", "tr"]);
  });
  it("refuses unknown ids, cycles, too many stages, bad inputs and nested chains", () => {
    expect(chainProblem(lookup(head(["nope"])), head(["nope"]))).toEqual({
      kind: "unknown",
      id: "nope",
    });
    const a = head(["b"]);
    const b = def("b", { then: ["head"] });
    expect(chainProblem(lookup(a, b), a)).toMatchObject({ kind: "cycle" });
    const self = head(["head"]);
    expect(chainProblem(lookup(self), self)).toMatchObject({ kind: "cycle" });
    const four = head(["b", "c", "d"]);
    expect(chainProblem(lookup(four, def("b"), def("c"), def("d")), four)).toEqual({
      kind: "too-many",
      count: 4,
    });
    const bad = head(["b"]);
    expect(chainProblem(lookup(bad, def("b", { input: "note" })), bad)).toEqual({
      kind: "input",
      id: "b",
    });
    const nest = head(["b"]);
    expect(chainProblem(lookup(nest, def("b", { then: ["c"] }), def("c")), nest)).toEqual({
      kind: "nested",
      id: "b",
    });
    const chk = head(["b"], { role: "check" });
    expect(chainProblem(lookup(chk, def("b")), chk)).toEqual({ kind: "head-check" });
    expect(chainProblem(lookup(), head([], { input: "previous" }))).toEqual({
      kind: "input",
      id: "head",
    });
    expect(chainProblem(lookup(), head([]))).toBeNull();
  });
  it("lists the problems of a whole registry", () => {
    const a = head(["x"]);
    expect([...chainProblems([a, def("other")]).keys()]).toEqual(["head"]);
  });
});

describe("check answers", () => {
  it("reads ok and issues", () => {
    expect(parseCheckAnswer('{"ok": true}')).toEqual({ ok: true, issues: [] });
    expect(
      parseCheckAnswer(
        '```json\n{"ok": false, "issues": [{"quote": "q", "problem": "bad"}, {"problem": ""}]}\n```',
      ),
    ).toEqual({
      ok: false,
      issues: [{ quote: "q", problem: "bad" }],
    });
    expect(() => parseCheckAnswer('{"issues": []}')).toThrow();
    expect(() => parseCheckAnswer("fine")).toThrow();
  });
});

/** A fake transport: each stage answers from a script and records the order of starts and ends. */
function fake(script: Record<string, (r: StageRun) => string>) {
  const log: string[] = [];
  let running = 0;
  const run = async (r: StageRun): Promise<StageOutcome> => {
    log.push(`start ${r.skill.id}#${String(r.attempt)}`);
    running += 1;
    expect(running).toBe(1); // a stage never starts before the previous one finished
    await Promise.resolve();
    const text = script[r.skill.id]!(r);
    running -= 1;
    log.push(`end ${r.skill.id}#${String(r.attempt)}`);
    return { ok: true, text };
  };
  return { run, log };
}

describe("running a chain", () => {
  const stages = [head(["check", "tr"]), def("check", { role: "check" }), def("tr")];
  it("runs draft, check, translate in order; each stage reads the one before", async () => {
    const seen: string[] = [];
    const f = fake({
      head: (r) => (seen.push(r.previous), "draft"),
      check: (r) => (seen.push(r.previous), '{"ok": true, "issues": []}'),
      tr: (r) => (seen.push(r.previous), `ko:${r.previous}`),
    });
    const end = await runChain(stages, "input", f.run);
    expect(end).toEqual({ kind: "done", text: "ko:draft" });
    expect(seen).toEqual(["input", "draft", "draft"]);
    expect(f.log).toEqual([
      "start head#0",
      "end head#0",
      "start check#0",
      "end check#0",
      "start tr#0",
      "end tr#0",
    ]);
  });
  it("stops on ok:false and keeps the draft and the issues", async () => {
    const f = fake({
      head: () => "draft",
      check: () => '{"ok": false, "issues": [{"quote": "a", "problem": "wrong"}]}',
      tr: () => "never",
    });
    const end = await runChain(stages, "input", f.run);
    expect(end).toEqual({
      kind: "stopped",
      stage: 1,
      issues: [{ quote: "a", problem: "wrong" }],
      text: "draft",
    });
    expect(f.log.some((l) => l.includes("tr"))).toBe(false);
  });
  it("retries the previous stage once with the issues, then checks again", async () => {
    const withRetry = [stages[0]!, def("check", { role: "check", retry: 1 }), stages[2]!];
    let checks = 0;
    const f = fake({
      head: (r) => (r.issues ? `fixed(${r.issues[0]!.problem})` : "draft"),
      check: (r) =>
        checks++ === 0
          ? '{"ok": false, "issues": [{"quote": "", "problem": "p"}]}'
          : (expect(r.previous).toBe("fixed(p)"), '{"ok": true}'),
      tr: (r) => r.previous,
    });
    expect(await runChain(withRetry, "in", f.run)).toEqual({ kind: "done", text: "fixed(p)" });
    expect(f.log.filter((l) => l.startsWith("start head"))).toEqual([
      "start head#0",
      "start head#1",
    ]);
  });
  it("stops after one retry when the check still fails (no loop)", async () => {
    const withRetry = [stages[0]!, def("check", { role: "check", retry: 1 })];
    const f = fake({ head: () => "d", check: () => '{"ok": false, "issues": [{"problem": "p"}]}' });
    const end = await runChain(withRetry, "in", f.run);
    expect(end.kind).toBe("stopped");
    expect(f.log.filter((l) => l.startsWith("start"))).toHaveLength(4);
  });
  it("ends with the checked draft when the last stage is a check", async () => {
    const f = fake({ head: () => "d", check: () => '{"ok": true}' });
    expect(await runChain(stages.slice(0, 2), "in", f.run)).toEqual({ kind: "done", text: "d" });
  });
  it("reports cancel and errors, and starts nothing after them", async () => {
    const calls: string[] = [];
    const end = await runChain(stages, "in", (r) => {
      calls.push(r.skill.id);
      return Promise.resolve(
        r.stage === 0 ? { ok: true, text: "d" } : { ok: false, reason: "cancelled" },
      );
    });
    expect(end).toEqual({ kind: "cancelled" });
    expect(calls).toEqual(["head", "check"]);
    const err = await runChain(stages, "in", () =>
      Promise.resolve({ ok: false, reason: "error", message: "boom" }),
    );
    expect(err).toEqual({ kind: "error", stage: 0, message: "boom" });
    const unreadable = await runChain(stages, "in", (r) =>
      Promise.resolve({ ok: true, text: r.stage === 0 ? "d" : "not json" }),
    );
    expect(unreadable).toMatchObject({ kind: "error", stage: 1 });
  });
});
