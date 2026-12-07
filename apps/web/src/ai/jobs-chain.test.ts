import { describe, expect, it } from "vitest";
import {
  AiError,
  runChain,
  type AiChatRequest,
  type AiChatResult,
  type AiSkillDef,
  type StageOutcome,
} from "@postapad/core";
import { createJobStore, type ChainControl, type JobRunner, type NewJob } from "./jobs";

const request: AiChatRequest = {
  model: "m",
  system: null,
  messages: [{ role: "user", content: "hi" }],
  maxTokens: 10,
  effort: null,
  stopSequences: [],
};
const stageJob = (skillId: string, providerId: string): NewJob => ({
  skillId,
  providerId,
  model: `m-${providerId}`,
  noteId: null,
  request,
});
const skill = (id: string, over: Partial<AiSkillDef> = {}): AiSkillDef => ({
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
const answer = (text: string): AiChatResult => ({
  model: "m",
  text,
  thinking: "",
  stop: "end",
  usage: null,
});

/** Three fake providers: each answers by a script keyed by its provider id; records the order of runs. */
function scripted(answers: Record<string, string[]>) {
  const order: string[] = [];
  let active = 0;
  const runner: JobRunner = async (job, signal) => {
    order.push(`${job.providerId}:${job.skillId}`);
    active += 1;
    expect(active).toBe(1);
    await new Promise((r) => setTimeout(r, 0));
    active -= 1;
    if (signal.aborted) throw new AiError("aborted", "Cancelled.");
    return answer(answers[job.providerId]!.shift()!);
  };
  return { runner, order };
}

const drive = (stages: AiSkillDef[], providers: string[], ctl: ChainControl) => (input: string) =>
  runChain(stages, input, async (r): Promise<StageOutcome> => {
    const job = await ctl.stage(stageJob(r.skill.id, providers[r.stage]!), {
      stage: r.stage,
      attempt: r.attempt,
    });
    if (job.state === "cancelled") return { ok: false, reason: "cancelled" };
    if (job.state !== "done")
      return { ok: false, reason: "error", message: job.error?.message ?? "" };
    return { ok: true, text: job.text };
  });

const stages = [
  skill("draft", { input: "selection" }),
  skill("check", { role: "check" }),
  skill("tr"),
];

describe("chain jobs", () => {
  it("runs three stages on three providers in order and suggests only the final output", async () => {
    const { runner, order } = scripted({ a: ["draft"], b: ['{"ok": true}'], c: ["ko:draft"] });
    const store = createJobStore({ runner, available: () => true });
    const parent = store.startChain({
      skillId: "draft",
      noteId: null,
      stages: stages.map((s, i) => ({
        skillId: s.id,
        role: s.role,
        providerId: "abc"[i]!,
        model: "m",
      })),
      toSuggestion: (text) => ({ kind: "text", text }),
      run: (ctl) => drive(stages, ["a", "b", "c"], ctl)("input"),
    });
    await store.idle();
    expect(order).toEqual(["a:draft", "b:check", "c:tr"]);
    const p = store.getJobs().find((j) => j.id === parent.id)!;
    expect(p.state).toBe("done");
    expect(p.text).toBe("ko:draft");
    expect(p.suggestion).toMatchObject({ kind: "text", text: "ko:draft", jobId: p.id });
    const kids = store.getJobs().filter((j) => j.chain?.kind === "stage");
    expect(kids.map((k) => k.state)).toEqual(["done", "done", "done"]);
    expect(kids.every((k) => k.suggestion === null)).toBe(true);
    expect(p.chain).toMatchObject({
      kind: "parent",
      children: [{ stage: 0 }, { stage: 1 }, { stage: 2 }],
    });
  });

  it("does not hold a provider slot: two stages on the same provider still run, one after the other", async () => {
    const { runner, order } = scripted({ a: ["draft", '{"ok": true}'] });
    const store = createJobStore({ runner, available: () => true });
    store.startChain({
      skillId: "draft",
      noteId: null,
      stages: [],
      run: (ctl) => drive(stages.slice(0, 2), ["a", "a"], ctl)("input"),
    });
    await store.idle();
    expect(order).toEqual(["a:draft", "a:check"]);
  });

  it("a failing check stops the chain with issues and no suggestion", async () => {
    const { runner, order } = scripted({
      a: ["draft"],
      b: ['{"ok": false, "issues": [{"quote": "x", "problem": "wrong"}]}'],
      c: ["never"],
    });
    const store = createJobStore({ runner, available: () => true });
    const parent = store.startChain({
      skillId: "draft",
      noteId: null,
      stages: [],
      toSuggestion: (text) => ({ kind: "text", text }),
      run: (ctl) => drive(stages, ["a", "b", "c"], ctl)("input"),
    });
    await store.idle();
    expect(order).toEqual(["a:draft", "b:check"]);
    const p = store.getJobs().find((j) => j.id === parent.id)!;
    expect(p.state).toBe("done");
    expect(p.suggestion).toBeNull();
    expect(p.text).toBe("draft");
    expect(p.chain).toMatchObject({
      stopped: { stage: 1, issues: [{ quote: "x", problem: "wrong" }] },
    });
  });

  it("cancelling the parent mid-chain stops the running stage and leaves no suggestion", async () => {
    const { runner, order } = scripted({ a: ["draft"], b: ['{"ok": true}'], c: ["x"] });
    const store = createJobStore({ runner, available: () => true });
    const parent = store.startChain({
      skillId: "draft",
      noteId: null,
      stages: [],
      toSuggestion: (text) => ({ kind: "text", text }),
      run: (ctl) => drive(stages, ["a", "b", "c"], ctl)("input"),
    });
    store.cancel(parent.id);
    await store.idle();
    const p = store.getJobs().find((j) => j.id === parent.id)!;
    expect(p.state).toBe("cancelled");
    expect(p.suggestion).toBeNull();
    expect(order.length).toBeLessThanOrEqual(1);
    expect(store.getJobs().some((j) => j.suggestion !== null)).toBe(false);
  });

  it("cancelling one stage cancels the chain; a stage cannot be retried alone; remove drops the stages", async () => {
    let release: () => void = () => undefined;
    const runner: JobRunner = (_job, signal) =>
      new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(new AiError("aborted", "Cancelled.")));
        release = () => resolve(answer("late"));
      });
    const store = createJobStore({ runner, available: () => true });
    const parent = store.startChain({
      skillId: "draft",
      noteId: null,
      stages: [],
      run: (ctl) => drive(stages, ["a", "b", "c"], ctl)("input"),
    });
    await Promise.resolve();
    const child = store.getJobs().find((j) => j.chain?.kind === "stage")!;
    store.cancel(child.id);
    await store.idle();
    release();
    expect(store.getJobs().find((j) => j.id === parent.id)!.state).toBe("cancelled");
    store.retry(child.id);
    expect(store.getJobs().find((j) => j.id === child.id)!.state).toBe("cancelled");
    store.remove(parent.id);
    expect(store.getJobs()).toEqual([]);
  });
});
