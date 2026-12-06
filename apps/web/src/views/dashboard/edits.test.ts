import { beforeEach, describe, expect, it, vi } from "vitest";

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const calls: string[] = [];
let inFlight = 0;
let maxInFlight = 0;
const gates: (() => void)[] = [];
let hold = false;

vi.mock("../../revisions/state", () => ({
  revisionBackend: () => ({
    listRevisions: async (id: string) => {
      calls.push(id);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (hold) await new Promise<void>((r) => gates.push(r));
      inFlight--;
      if (id === "BAD") throw new Error("unreadable");
      return {
        revisions: [
          { at: NOW - 1000, reason: "auto" },
          { at: NOW - 2000, reason: "manual" },
          { at: NOW - 3000, reason: "prune-marker" },
        ],
        pruned: [],
      };
    },
  }),
}));
vi.mock("../../settings", () => ({
  getSettings: () => ({ revisionHistory: true }),
  subscribeSettings: () => () => undefined,
}));
vi.mock("../../notes/store", () => ({
  allEntries: () => [{ id: "A", rev: "r1" }],
}));

import { cachedEdits, countAllEdits, editsVisible, requestEdits } from "./edits";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  calls.length = 0;
  maxInFlight = 0;
  hold = false;
});

describe("edits", () => {
  it("is visible with history on and a revision backend", () => {
    expect(editsVisible()).toBe(true);
  });

  it("counts every note in the given order and treats an unreadable note as 0", async () => {
    const progress: number[] = [];
    const map = await countAllEdits(["N1", "BAD", "N2"], (d) => progress.push(d));
    expect(calls).toEqual(["N1", "BAD", "N2"]);
    expect(progress).toEqual([1, 2, 3]);
    expect(map.get("BAD")).toBe(0);
    expect(map.get("N1")).toBeGreaterThanOrEqual(1);
  });

  it("serves a second request for the same note and rev from the cache", async () => {
    await new Promise<void>((r) => requestEdits("C1", "v1", () => r()));
    const n = calls.length;
    expect(cachedEdits("C1", "v1")).not.toBeNull();
    expect(cachedEdits("C1", "v2")).toBeNull();
    await new Promise<void>((r) => requestEdits("C1", "v1", () => r()));
    expect(calls.length).toBe(n);
  });

  it("keeps at most 4 reads in flight and skips cancelled jobs", async () => {
    hold = true;
    const done: string[] = [];
    const cancels = ["Q1", "Q2", "Q3", "Q4", "Q5", "Q6"].map((id) =>
      requestEdits(id, "v", () => done.push(id)),
    );
    cancels[5]!(); // Q6 leaves the screen before it starts
    expect(maxInFlight).toBe(4);
    hold = false;
    while (gates.length) gates.shift()!();
    await vi.waitFor(() => expect(done.length).toBe(5));
    expect(calls).not.toContain("Q6");
    expect(maxInFlight).toBe(4);
  });
});
