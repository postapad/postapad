import { describe, expect, it } from "vitest";
import type { FileBlobEntry } from "./blob-store";
import { DEFAULT_GRACE_MS, sweepOrphanFiles } from "./blob-sweep";
import { SWEEP_INTERVAL_MS, SWEEP_KEY, sweepDue, sweepIfDue } from "./blob-sweep-startup";

const NOW = 2_000_000_000_000;
const DAY = DEFAULT_GRACE_MS;

function setup(entries: FileBlobEntry[], refs: string[]) {
  const removed: string[] = [];
  const files = {
    list: async () => entries,
    remove: async (noteId: string, file: string) => void removed.push(`${noteId}/${file}`),
  };
  const run = (graceMs?: number) =>
    sweepOrphanFiles({
      files,
      now: NOW,
      readReferences: async () => new Set(refs),
      ...(graceMs === undefined ? {} : { graceMs }),
    });
  return { removed, run };
}
const entry = (noteId: string, file: string, age: number, size = 10): FileBlobEntry => ({
  noteId,
  file,
  size,
  modifiedAt: NOW - age,
});

describe("sweepOrphanFiles", () => {
  it("keeps a referenced file however old it is (also of a trashed note: its row stays)", async () => {
    const s = setup(
      [entry("n1", "a-b.bin", 30 * DAY), entry("n2", "c-d.bin", 30 * DAY)],
      ["n1/a-b.bin", "n2/c-d.bin"],
    );
    expect(await s.run()).toEqual({ scanned: 2, removed: 0, removedBytes: 0, kept: 2 });
    expect(s.removed).toEqual([]);
  });

  it("keeps an unreferenced file younger than the grace period", async () => {
    const s = setup([entry("n1", "a-b.bin", DAY - 1)], []);
    expect((await s.run()).removed).toBe(0);
    expect(s.removed).toEqual([]);
  });

  it("removes an unreferenced file older than the grace period and counts bytes", async () => {
    const s = setup(
      [
        entry("n1", "a-b.bin", DAY, 7),
        entry("n1", "c-d.bin", 5 * DAY, 5),
        entry("n1", "e-f.bin", 5 * DAY),
      ],
      ["n1/e-f.bin"],
    );
    expect(await s.run()).toEqual({ scanned: 3, removed: 2, removedBytes: 12, kept: 1 });
    expect(s.removed).toEqual(["n1/a-b.bin", "n1/c-d.bin"]);
  });

  it("keeps files dated in the future, files without a date and files with unexpected names", async () => {
    const s = setup(
      [
        entry("n1", "a-b.bin", -DAY),
        { noteId: "n1", file: "c-d.bin", size: 1, modifiedAt: 0 },
        entry("n1", "notes.txt", 9 * DAY),
        entry("n1", "../x.bin", 9 * DAY),
      ],
      [],
    );
    expect((await s.run()).removed).toBe(0);
  });

  it("honours a custom grace period and survives a failing removal", async () => {
    const files = {
      list: async () => [entry("n1", "a-b.bin", 5), entry("n1", "c-d.bin", 5)],
      remove: async (_n: string, f: string) => {
        if (f === "a-b.bin") throw new Error("busy");
      },
    };
    const r = await sweepOrphanFiles({
      files,
      now: NOW,
      graceMs: 1,
      readReferences: async () => new Set(),
    });
    expect(r).toMatchObject({ removed: 1, kept: 1 });
  });
});

describe("daily rate limit", () => {
  const store = (initial?: string) => {
    const m = new Map<string, string>(initial === undefined ? [] : [[SWEEP_KEY, initial]]);
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      m,
    };
  };
  const result = { scanned: 3, removed: 1, removedBytes: 9, kept: 2 };

  it("is due when never run, garbage, or a day old; not before", () => {
    expect(sweepDue(store(), NOW)).toBe(true);
    expect(sweepDue(store("nope"), NOW)).toBe(true);
    expect(sweepDue(store(String(NOW - SWEEP_INTERVAL_MS)), NOW)).toBe(true);
    expect(sweepDue(store(String(NOW - SWEEP_INTERVAL_MS + 1)), NOW)).toBe(false);
  });

  it("records the time and logs counts and bytes; a second call the same day does nothing", async () => {
    const st = store();
    const logs: string[] = [];
    let runs = 0;
    const run = async () => (runs++, result);
    expect(
      await sweepIfDue(
        st,
        () => NOW,
        run,
        (m) => logs.push(m),
      ),
    ).toEqual(result);
    expect(st.m.get(SWEEP_KEY)).toBe(String(NOW));
    expect(logs[0]).toContain("removed 1 (9 bytes)");
    expect(
      await sweepIfDue(
        st,
        () => NOW + 1000,
        run,
        (m) => logs.push(m),
      ),
    ).toBeNull();
    expect(runs).toBe(1);
  });

  it("does not record a failed sweep", async () => {
    const st = store();
    const r = await sweepIfDue(
      st,
      () => NOW,
      async () => Promise.reject(new Error("x")),
      () => undefined,
    );
    expect(r).toBeNull();
    expect(st.m.has(SWEEP_KEY)).toBe(false);
  });
});
