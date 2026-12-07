import { describe, expect, it } from "vitest";
import { MAX_FINISHED_JOBS, applyTextEdits, pruneFinished, selectRunnable } from "./queue";
import type { AiJobState } from "./types";

const job = (id: string, seq: number, providerId: string, state: AiJobState) => ({
  id,
  seq,
  providerId,
  state,
});

describe("selectRunnable", () => {
  it("starts the lowest seq per idle provider, in seq order", () => {
    const jobs = [
      job("c", 3, "b", "queued"),
      job("a", 1, "a", "queued"),
      job("b", 2, "a", "queued"),
      job("d", 4, "c", "running"),
      job("e", 5, "c", "queued"),
      job("f", 0, "b", "done"),
    ];
    expect(selectRunnable(jobs)).toEqual(["a", "c"]);
  });
  it("is independent of input order", () => {
    const jobs = [
      job("x", 9, "p", "queued"),
      job("y", 2, "p", "queued"),
      job("z", 5, "q", "queued"),
    ];
    expect(selectRunnable(jobs)).toEqual(selectRunnable([...jobs].reverse()));
    expect(selectRunnable(jobs)).toEqual(["y", "z"]);
  });
});

describe("pruneFinished", () => {
  it("drops the oldest finished jobs only", () => {
    const jobs = Array.from({ length: MAX_FINISHED_JOBS + 3 }, (_, i) =>
      job(`j${String(i)}`, i, "p", "done"),
    );
    jobs.push(job("q", 0, "p", "queued"));
    const out = pruneFinished(jobs);
    expect(out).toHaveLength(MAX_FINISHED_JOBS + 1);
    expect(out.map((j) => j.id)).not.toContain("j0");
    expect(out.map((j) => j.id)).toContain("q");
    expect(pruneFinished(jobs.slice(0, 3))).toEqual(jobs.slice(0, 3));
  });
});

describe("applyTextEdits", () => {
  const text = "Hello world, 안녕\n";
  it("applies non-overlapping edits in any order", () => {
    const r = applyTextEdits(text, [
      { from: 13, to: 15, expected: "안녕", insert: "반가워" },
      { from: 0, to: 5, expected: "Hello", insert: "Hi" },
      { from: 16, to: 16, expected: "", insert: "end\n" },
    ]);
    expect(r).toEqual({ ok: true, text: "Hi world, 반가워\nend\n" });
  });
  it("refuses stale, overlapping and out-of-range edits without changing anything", () => {
    expect(applyTextEdits(text, [{ from: 0, to: 5, expected: "Howdy", insert: "x" }])).toEqual({
      ok: false,
      reason: "stale",
      index: 0,
    });
    expect(
      applyTextEdits(text, [
        { from: 0, to: 5, expected: "Hello", insert: "x" },
        { from: 4, to: 6, expected: "o ", insert: "y" },
      ]),
    ).toEqual({ ok: false, reason: "overlap", index: 1 });
    expect(applyTextEdits(text, [{ from: 10, to: 99, expected: "", insert: "" }])).toMatchObject({
      ok: false,
      reason: "range",
    });
    expect(applyTextEdits(text, [{ from: 1.5, to: 2, expected: "", insert: "" }])).toMatchObject({
      reason: "range",
    });
    expect(applyTextEdits(text, [])).toEqual({ ok: true, text });
  });
});
