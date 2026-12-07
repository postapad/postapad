import { describe, expect, it } from "vitest";
import {
  FinishedTransaction,
  InactiveTransaction,
  WritePlan,
  type WriteTarget,
} from "./idb-writes";

interface Issued {
  readonly op: string;
  /** True when the code had yielded (a microtask ran) since the first write of this transaction. */
  readonly afterYield: boolean;
}

/**
 * A fake transaction that records every write and whether the code yielded since the first one: the first write
 * queues a microtask, which only runs once the issuing code awaits or returns to the event loop.
 */
function fakeTransaction(
  options: { refuse?: (index: number) => DOMException | null } = {},
): WriteTarget & { issued: Issued[] } {
  const issued: Issued[] = [];
  let yielded = false;
  const record = (op: string): { onerror: unknown } => {
    const error = options.refuse?.(issued.length) ?? null;
    if (error) throw error;
    if (issued.length === 0) queueMicrotask(() => (yielded = true));
    issued.push({ op, afterYield: yielded });
    return { onerror: null };
  };
  return {
    issued,
    objectStore: (name) => ({
      put: (value) => record(`put ${name} ${JSON.stringify(value)}`),
      delete: (key) => record(`delete ${name} ${JSON.stringify(key)}`),
    }),
  };
}

describe("WritePlan", () => {
  it("issues every staged write, in order, without yielding in between", async () => {
    const plan = new WritePlan();
    plan.put("revisions", { seq: 7 });
    // A body may still await reads after staging: nothing reaches the transaction before `issue`.
    await Promise.resolve();
    plan.put("revisionTexts", { seq: 7, text: "x" });
    plan.delete("meta", "revlog:A");
    const tx = fakeTransaction();
    expect(tx.issued).toEqual([]);
    plan.issue(tx);
    expect(tx.issued.map((w) => w.op)).toEqual([
      'put revisions {"seq":7}',
      'put revisionTexts {"seq":7,"text":"x"}',
      'delete meta "revlog:A"',
    ]);
    expect(tx.issued.every((w) => !w.afterYield)).toBe(true);
    expect(plan.started).toBe(true);
  });

  it("reports a transaction that ended before the first write, having written nothing", () => {
    const plan = new WritePlan();
    plan.put("texts", { id: "A" });
    plan.put("summaries", { b: "nA" });
    const tx = fakeTransaction({
      refuse: () => new DOMException("finished", "InvalidStateError"),
    });
    expect(() => plan.issue(tx)).toThrow(FinishedTransaction);
    expect(tx.issued).toEqual([]);
    expect(plan.started).toBe(false);
  });

  it("an inactive transaction takes nothing now and every write on the next try", () => {
    const plan = new WritePlan();
    plan.put("texts", { id: "A" });
    plan.put("summaries", { b: "nA" });
    const inactive = fakeTransaction({
      refuse: () => new DOMException("inactive", "TransactionInactiveError"),
    });
    expect(() => plan.issue(inactive)).toThrow(InactiveTransaction);
    expect(inactive.issued).toEqual([]);
    expect(plan.started).toBe(false);
    expect(() => plan.put("texts", { id: "B" })).toThrow(/after the writes were issued/);
    const active = fakeTransaction();
    plan.issue(active);
    expect(active.issued.map((w) => w.op)).toEqual([
      'put texts {"id":"A"}',
      'put summaries {"b":"nA"}',
    ]);
    expect(active.issued.every((w) => !w.afterYield)).toBe(true);
  });

  it("passes any other failure on, also one after the first write (the caller aborts: never a rerun)", () => {
    const data = new WritePlan();
    data.put("texts", { id: "A" });
    const bad = new DOMException("bad key", "DataError");
    expect(() => data.issue(fakeTransaction({ refuse: () => bad }))).toThrow(bad);

    const late = new WritePlan();
    late.put("texts", { id: "A" });
    late.put("texts", { id: "B" });
    const inactive = new DOMException("inactive", "TransactionInactiveError");
    const tx = fakeTransaction({ refuse: (i) => (i === 1 ? inactive : null) });
    let thrown: unknown;
    try {
      late.issue(tx);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(inactive);
    expect(thrown).not.toBeInstanceOf(FinishedTransaction);
    expect(late.started).toBe(true);
  });

  it("refuses a write staged after the writes were issued, and a second issue", () => {
    const plan = new WritePlan();
    plan.put("texts", { id: "A" });
    plan.issue(fakeTransaction());
    expect(() => plan.put("texts", { id: "B" })).toThrow(/after the writes were issued/);
    expect(() => plan.issue(fakeTransaction())).toThrow(/already issued/);
  });

  it("knows which stores have staged writes", () => {
    const plan = new WritePlan();
    expect(plan.touches("groups")).toBe(false);
    plan.delete("groups", "a");
    expect(plan.touches("groups")).toBe(true);
    expect(plan.touches("texts")).toBe(false);
    expect(plan.size).toBe(1);
  });

  it("an empty plan issues nothing", () => {
    const plan = new WritePlan();
    const tx = fakeTransaction({ refuse: () => new DOMException("finished", "InvalidStateError") });
    expect(() => plan.issue(tx)).not.toThrow();
    expect(plan.started).toBe(false);
  });
});
