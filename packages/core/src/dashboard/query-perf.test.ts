import { describe, expect, it } from "vitest";
import { dashboardCounts, dashboardRows, groupCounts } from "./query";
import { DASHBOARD_SORT_KEYS, DASHBOARD_TABS } from "./types";
import { DAY, NOW, type LabeledNote as DashboardNote } from "./fixtures";

// Reports timings; asserts only that the work is correct, never a time (timing is not a gate).
describe("dashboard query at 10 000 notes", () => {
  const notes: DashboardNote[] = [];
  const edits = new Map<string, number>();
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let i = 0; i < 10_000; i++) {
    const id = `N${String(i).padStart(6, "0")}`;
    edits.set(id, Math.floor(rnd() * 30));
    notes.push({
      id,
      rev: "r",
      titleKey: `note ${Math.floor(rnd() * 5000)}`,
      created: NOW - Math.floor(rnd() * 60 * DAY),
      modified: NOW - Math.floor(rnd() * 60 * DAY),
      trashedAt: rnd() < 0.05 ? NOW : null,
      archived: rnd() < 0.1,
      pinned: rnd() < 0.05,
      group: ["", "a", "a/b", "c"][Math.floor(rnd() * 4)]!,
      labels: rnd() < 0.5 ? ["x", "y"] : [],
    });
  }
  it("measures dashboardRows and counts", () => {
    const times: number[] = [];
    let total = 0;
    for (const tab of DASHBOARD_TABS) {
      for (const key of DASHBOARD_SORT_KEYS) {
        const t0 = performance.now();
        const r = dashboardRows(
          notes,
          { tab, labels: [], group: null },
          { key, dir: "desc" },
          { now: NOW, edits, labelsOf: (n) => n.labels },
        );
        times.push(performance.now() - t0);
        total += r.rows.length;
      }
    }
    const t1 = performance.now();
    const c = dashboardCounts(notes, NOW);
    const g = groupCounts(notes);
    const countMs = performance.now() - t1;
    times.sort((a, b) => a - b);
    const median = times[Math.floor(times.length / 2)]!;
    console.log(
      `dashboardRows 10k: median ${median.toFixed(1)} ms, max ${times.at(-1)!.toFixed(1)} ms; counts ${countMs.toFixed(1)} ms`,
    );
    expect(total).toBeGreaterThan(0);
    expect(c.all + c.archived + c.trash).toBe(10_000);
    expect([...g.values()].reduce((a, b) => a + b, 0)).toBe(c.all);
  });
});
