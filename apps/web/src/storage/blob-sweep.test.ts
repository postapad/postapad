import { describe, expect, it } from "vitest";
import type { FileBlobEntry, QuarantinedEntry } from "./blob-store";
import {
  DEFAULT_GRACE_MS,
  DEFAULT_QUARANTINE_MS,
  sweepOrphanFiles,
  type SweepOptions,
} from "./blob-sweep";
import { SWEEP_INTERVAL_MS, SWEEP_KEY, sweepDue, sweepIfDue } from "./blob-sweep-startup";

const NOW = 2_000_000_000_000;
const DAY = DEFAULT_GRACE_MS;
const WEEK = DEFAULT_QUARANTINE_MS;

interface Setup {
  entries?: FileBlobEntry[];
  held?: QuarantinedEntry[];
  refs?: string[];
  notes?: string[];
  failQuarantine?: string[];
}

function setup(o: Setup) {
  const calls: string[] = [];
  const files = {
    list: async () => (calls.push("list"), o.entries ?? []),
    listQuarantined: async () => (calls.push("listQuarantined"), o.held ?? []),
    quarantine: async (noteId: string, file: string, at: number) => {
      if (o.failQuarantine?.includes(file)) throw new Error("busy");
      calls.push(`quarantine ${noteId}/${file} @${at}`);
    },
    restoreQuarantined: async (noteId: string, file: string) => {
      calls.push(`restore ${noteId}/${file}`);
      return true;
    },
    removeQuarantined: async (noteId: string, file: string, at: number) =>
      void calls.push(`remove ${noteId}/${file} @${at}`),
  };
  const notes = o.notes ?? ["N1", "N2"];
  const run = (options: SweepOptions = {}) =>
    sweepOrphanFiles({
      files,
      now: NOW,
      readReferences: async () => (
        calls.push("refs"),
        { files: new Set(o.refs ?? []), notes: new Set(notes) }
      ),
      ...options,
    });
  const moves = () => calls.filter((c) => !["list", "listQuarantined", "refs"].includes(c));
  return { calls, moves, run };
}
const entry = (noteId: string, file: string, age: number, size = 10): FileBlobEntry => ({
  noteId,
  file,
  size,
  modifiedAt: NOW - age,
});
const held = (noteId: string, file: string, age: number, size = 10): QuarantinedEntry => ({
  noteId,
  file,
  size,
  quarantinedAt: NOW - age,
});

describe("sweepOrphanFiles", () => {
  it("keeps a referenced file however old it is (also of a trashed note: its row stays)", async () => {
    const s = setup({
      entries: [entry("N1", "a-b.bin", 30 * DAY), entry("N2", "c-d.bin", 30 * DAY)],
      refs: ["N1/a-b.bin", "N2/c-d.bin"],
    });
    expect(await s.run()).toMatchObject({ scanned: 2, quarantined: 0, removed: 0, kept: 2 });
    expect(s.moves()).toEqual([]);
  });

  it("keeps an unreferenced file younger than the grace period", async () => {
    const s = setup({ entries: [entry("N1", "a-b.bin", DAY - 1)] });
    expect((await s.run()).quarantined).toBe(0);
    expect(s.moves()).toEqual([]);
  });

  it("quarantines (never deletes) an unreferenced file older than the grace period", async () => {
    const s = setup({
      entries: [
        entry("N1", "a-b.bin", DAY, 7),
        entry("N1", "c-d.bin", 5 * DAY, 5),
        entry("N1", "e-f.bin", 5 * DAY),
      ],
      refs: ["N1/e-f.bin"],
    });
    expect(await s.run()).toEqual({
      scanned: 3,
      quarantined: 2,
      quarantinedBytes: 12,
      restored: 0,
      removed: 0,
      removedBytes: 0,
      kept: 1,
    });
    expect(s.moves()).toEqual([`quarantine N1/a-b.bin @${NOW}`, `quarantine N1/c-d.bin @${NOW}`]);
  });

  it("keeps files dated in the future, files without a date and files with unexpected names", async () => {
    const s = setup({
      entries: [
        entry("N1", "a-b.bin", -DAY),
        entry("N1", "g-h.bin", -1),
        { noteId: "N1", file: "c-d.bin", size: 1, modifiedAt: 0 },
        entry("N1", "notes.txt", 9 * DAY),
        entry("N1", "../x.bin", 9 * DAY),
        entry("N1", "p", 9 * DAY),
      ],
    });
    expect((await s.run()).quarantined).toBe(0);
    expect(s.moves()).toEqual([]);
  });

  it("keeps every file in the folder of a note the database does not have (a reset database, a purge cut short)", async () => {
    const s = setup({
      entries: [entry("GONE", "a-b.bin", 30 * DAY), entry("N1", "c-d.bin", 30 * DAY)],
      notes: ["N1"],
    });
    expect(await s.run()).toMatchObject({ quarantined: 1, kept: 1 });
    expect(s.moves()).toEqual([`quarantine N1/c-d.bin @${NOW}`]);
  });

  it("sweeps nothing in an empty database however many files there are", async () => {
    const s = setup({
      entries: [entry("N1", "a-b.bin", 30 * DAY), entry("N2", "c-d.bin", 30 * DAY)],
      notes: [],
    });
    expect((await s.run()).quarantined).toBe(0);
    expect(s.moves()).toEqual([]);
  });

  it("reads the references only after listing the files and the quarantine", async () => {
    const s = setup({ entries: [entry("N1", "a-b.bin", 2 * DAY)] });
    await s.run();
    expect(s.calls.slice(0, 3)).toEqual(["list", "listQuarantined", "refs"]);
  });

  it("moves nothing when the listing or the reference read fails", async () => {
    const s = setup({ entries: [entry("N1", "a-b.bin", 2 * DAY)] });
    await expect(
      sweepOrphanFiles({
        files: {
          list: async () => [entry("N1", "a-b.bin", 2 * DAY)],
          listQuarantined: async () => [held("N1", "c-d.bin", 2 * WEEK)],
          quarantine: async () => void s.calls.push("quarantine"),
          restoreQuarantined: async () => (s.calls.push("restore"), true),
          removeQuarantined: async () => void s.calls.push("remove"),
        },
        now: NOW,
        readReferences: () => Promise.reject(new Error("aborted")),
      }),
    ).rejects.toThrow("aborted");
    await expect(
      sweepOrphanFiles({
        files: {
          list: () => Promise.reject(new Error("gone")),
          listQuarantined: async () => [],
          quarantine: async () => void s.calls.push("quarantine"),
          restoreQuarantined: async () => true,
          removeQuarantined: async () => undefined,
        },
        now: NOW,
        readReferences: async () => ({ files: new Set(), notes: new Set(["N1"]) }),
      }),
    ).rejects.toThrow("gone");
    expect(s.calls).toEqual([]);
  });

  it("honours a custom grace period and survives a failing move", async () => {
    const s = setup({
      entries: [entry("N1", "a-b.bin", 5), entry("N1", "c-d.bin", 5)],
      failQuarantine: ["a-b.bin"],
    });
    expect(await s.run({ graceMs: 1 })).toMatchObject({ quarantined: 1, kept: 1 });
    expect(s.moves()).toEqual([`quarantine N1/c-d.bin @${NOW}`]);
  });

  it("deletes a quarantined file only a week after it was quarantined", async () => {
    const s = setup({
      held: [
        held("N1", "a-b.bin", WEEK - 1),
        held("N1", "c-d.bin", WEEK, 3),
        held("GONE", "e-f.bin", 3 * WEEK, 4),
      ],
    });
    expect(await s.run()).toMatchObject({ scanned: 3, removed: 2, removedBytes: 7, kept: 1 });
    expect(s.moves()).toEqual([
      `remove N1/c-d.bin @${NOW - WEEK}`,
      `remove GONE/e-f.bin @${NOW - 3 * WEEK}`,
    ]);
  });

  it("keeps a quarantined file whose quarantine time is in the future or unknown (clock set back)", async () => {
    const s = setup({
      held: [
        held("N1", "a-b.bin", -DAY),
        { noteId: "N1", file: "c-d.bin", size: 1, quarantinedAt: 0 },
      ],
    });
    expect(await s.run({ quarantineMs: 0 })).toMatchObject({ removed: 0, kept: 2 });
    expect(s.moves()).toEqual([]);
  });

  it("puts a quarantined file back when a row refers to it again, however long it was there", async () => {
    const s = setup({ held: [held("N1", "a-b.bin", 3 * WEEK)], refs: ["N1/a-b.bin"] });
    expect(await s.run()).toMatchObject({ restored: 1, removed: 0 });
    expect(s.moves()).toEqual(["restore N1/a-b.bin"]);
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
  const result = {
    scanned: 3,
    quarantined: 1,
    quarantinedBytes: 9,
    restored: 0,
    removed: 0,
    removedBytes: 0,
    kept: 2,
  };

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
    expect(logs[0]).toContain("quarantined 1 (9 bytes)");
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
