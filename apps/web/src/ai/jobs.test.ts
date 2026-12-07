import { describe, expect, it } from "vitest";
import { AiError, MAX_FINISHED_JOBS, type AiChatRequest, type AiChatResult } from "@postapad/core";
import { createJobMirror, createJobStore, type JobRunner, type NewJob } from "./jobs";

const request: AiChatRequest = {
  model: "m",
  system: null,
  messages: [{ role: "user", content: "hi" }],
  maxTokens: 10,
  effort: null,
  stopSequences: [],
};
const nj = (providerId = "p", over: Partial<NewJob> = {}): NewJob => ({
  skillId: "s",
  providerId,
  model: "m",
  noteId: null,
  request,
  ...over,
});
const result = (text: string): AiChatResult => ({
  model: "m",
  text,
  thinking: "",
  stop: "end",
  usage: null,
});

interface Gate {
  id: string;
  resolve(r: AiChatResult): void;
  reject(e: unknown): void;
  signal: AbortSignal;
  emit(e: Parameters<Parameters<JobRunner>[2]>[0]): void;
}

function manual(): { runner: JobRunner; started: Gate[] } {
  const started: Gate[] = [];
  const runner: JobRunner = (job, signal, onEvent) =>
    new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new AiError("aborted", "Cancelled.")));
      started.push({ id: job.id, resolve, reject, signal, emit: onEvent });
    });
  return { runner, started };
}

describe("job store", () => {
  it("serializes per provider in seq order and runs providers concurrently", async () => {
    const { runner, started } = manual();
    const s = createJobStore({ runner, available: () => true });
    s.enqueue(nj("a"));
    s.enqueue(nj("a"));
    s.enqueue(nj("b"));
    expect(started.map((g) => g.id)).toEqual(["job-1", "job-3"]);
    started[0]!.resolve(result("one"));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(started.map((g) => g.id)).toEqual(["job-1", "job-3", "job-2"]);
    started[1]!.resolve(result("b"));
    started[2]!.resolve(result("two"));
    await s.idle();
    expect(s.getJobs().map((j) => [j.id, j.state, j.text])).toEqual([
      ["job-1", "done", "one"],
      ["job-2", "done", "two"],
      ["job-3", "done", "b"],
    ]);
  });

  it("streams text and thinking into the job", async () => {
    const { runner, started } = manual();
    const s = createJobStore({ runner, available: () => true });
    s.enqueue(nj());
    started[0]!.emit({ type: "thinking", text: "hm" });
    started[0]!.emit({ type: "text", text: "ab" });
    started[0]!.emit({ type: "text", text: "c" });
    expect(s.getJobs()[0]).toMatchObject({ text: "abc", thinking: "hm", state: "running" });
    started[0]!.resolve(result("abc"));
    await s.idle();
  });

  it("cancels queued and running jobs; a running one ends cancelled", async () => {
    const { runner, started } = manual();
    const s = createJobStore({ runner, available: () => true });
    s.enqueue(nj());
    s.enqueue(nj());
    s.cancel("job-2");
    expect(s.getJobs()[1]!.state).toBe("cancelled");
    s.cancel("job-1");
    expect(started[0]!.signal.aborted).toBe(true);
    await s.idle();
    expect(s.getJobs()[0]!.state).toBe("cancelled");
    expect(started).toHaveLength(1); // the cancelled queued job never started
  });

  it("records an error and retry re-queues with a new seq", async () => {
    const { runner, started } = manual();
    const s = createJobStore({ runner, available: () => true });
    s.enqueue(nj());
    started[0]!.reject(new AiError("rate-limit", "Slow down."));
    await s.idle();
    expect(s.getJobs()[0]).toMatchObject({ state: "error", error: { kind: "rate-limit" } });
    s.retry("job-1");
    expect(s.getJobs()[0]).toMatchObject({ seq: 2, state: "running", error: null, text: "" });
    started[1]!.resolve(result("ok"));
    await s.idle();
    expect(s.getJobs()[0]!.state).toBe("done");
  });

  it("refuses to enqueue while the gate is closed", () => {
    const s = createJobStore({ runner: manual().runner, available: () => false });
    expect(() => s.enqueue(nj())).toThrow(expect.objectContaining({ kind: "config" }));
  });

  it("prunes old finished jobs and tracks seen/remove", async () => {
    const s = createJobStore({ runner: async () => result("x"), available: () => true });
    for (let i = 0; i < MAX_FINISHED_JOBS + 5; i++) s.enqueue(nj());
    await s.idle();
    expect(s.getJobs()).toHaveLength(MAX_FINISHED_JOBS);
    const id = s.getJobs()[0]!.id;
    s.markSeen(id);
    expect(s.isSeen(id)).toBe(true);
    s.remove(id);
    expect(s.getJobs().some((j) => j.id === id)).toBe(false);
    expect(s.isSeen(id)).toBe(false);
  });

  it("keeps the request as sent and never a key", async () => {
    const s = createJobStore({ runner: async () => result("x"), available: () => true });
    s.enqueue(nj());
    await s.idle();
    expect(s.getJobs()[0]!.sent).toEqual(request);
    expect(JSON.stringify(s.getJobs())).not.toMatch(/sk-|authorization|x-api-key/i);
  });

  it("mirror replaces its snapshot and notifies", () => {
    const m = createJobMirror();
    let n = 0;
    m.subscribe(() => n++);
    const s = createJobStore({ runner: manual().runner, available: () => true });
    s.enqueue(nj());
    m.replace(s.getJobs());
    expect(m.getJobs()).toHaveLength(1);
    expect(n).toBe(1);
  });
});

describe("job notices", () => {
  it("keeps the input notice, adds the window used and an answer cut at the length limit", async () => {
    const { runner, started } = manual();
    const s = createJobStore({ runner, available: () => true });
    const cut = { kind: "input-cut" as const, sent: 100, total: 300, canSplit: false };
    s.enqueue(nj("p", { notices: [cut] }));
    started[0]!.resolve({ ...result("half an ans"), stop: "max-tokens", contextLength: 24_576 });
    await s.idle();
    expect(s.getJobs()[0]).toMatchObject({
      state: "done",
      text: "half an ans",
      contextLength: 24_576,
      notices: [cut, { kind: "length-cut" }],
    });
  });

  it("never turns a cut-off answer into a suggestion", async () => {
    const { runner, started } = manual();
    const s = createJobStore({ runner, available: () => true });
    let parsed = false;
    s.enqueue(
      nj("p", {
        toSuggestion: () => {
          parsed = true;
          return null;
        },
      }),
    );
    started[0]!.resolve({ ...result("# Ti"), stop: "max-tokens" });
    await s.idle();
    expect(parsed).toBe(false);
    expect(s.getJobs()[0]).toMatchObject({
      state: "error",
      suggestion: null,
      error: { message: "The answer was cut off at the length limit." },
      notices: [{ kind: "length-cut" }],
    });
  });

  it("reports an input the server cut, and keeps which wait ran out on a timeout", async () => {
    const { runner, started } = manual();
    const s = createJobStore({ runner, available: () => true });
    s.enqueue(nj());
    s.enqueue(nj("q"));
    started[0]!.resolve({ ...result("x"), inputCut: { promptTokens: 4000, contextLength: 8192 } });
    started[1]!.reject(
      new AiError("timeout", "No answer.", { wait: { which: "first-byte", ms: 600_000 } }),
    );
    await s.idle();
    expect(s.getJobs()[0]!.notices).toEqual([
      { kind: "server-cut", promptTokens: 4000, contextLength: 8192 },
    ]);
    expect(s.getJobs()[1]!.error).toMatchObject({
      kind: "timeout",
      wait: { which: "first-byte", ms: 600_000 },
    });
  });
});

describe("job store proposals", () => {
  const draft = {
    kind: "text-edit" as const,
    noteId: "N",
    base: "h",
    edits: [{ from: 0, to: 0, expected: "", insert: "x" }],
  };
  it("adds a finished job with a waiting suggestion that is decided once", () => {
    const { runner, started } = manual();
    const s = createJobStore({ runner, available: () => true });
    const j = s.propose({
      skillId: "chat-insert",
      providerId: "p",
      model: "m",
      noteId: "N",
      draft,
    });
    expect(started).toHaveLength(0);
    expect(j).toMatchObject({ state: "done", sent: null, decision: null });
    expect(j.suggestion).toMatchObject({ kind: "text-edit", jobId: j.id });
    s.decide(j.id, "rejected");
    s.decide(j.id, "accepted");
    expect(s.getJobs()[0]!.decision).toBe("rejected");
  });
  it("refuses while AI is not available", () => {
    const { runner } = manual();
    const s = createJobStore({ runner, available: () => false });
    expect(() =>
      s.propose({ skillId: "chat-insert", providerId: "p", model: "m", noteId: "N", draft }),
    ).toThrow();
  });
});
