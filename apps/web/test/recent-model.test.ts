import { describe, expect, it } from "vitest";
import { buildRecent, type RecentEntry } from "../src/views/recent/model";

const at = (iso: string): number => Date.parse(iso);
const entry = (id: string, over: Partial<RecentEntry> = {}): RecentEntry => ({
  id,
  title: id,
  untitled: false,
  group: "",
  created: at("2026-12-01T09:00:00Z"),
  modified: at("2026-12-01T09:00:00Z"),
  trashedAt: null,
  archived: false,
  ...over,
});
const OPTS = { showArchived: false, showTrash: false, limit: 200 };

describe("buildRecent", () => {
  it("sorts by last change, groups by day in the given zone and marks notes created that day", () => {
    const list = buildRecent(
      [
        entry("A", { modified: at("2026-12-05T10:00:00Z"), created: at("2026-12-05T08:00:00Z") }),
        entry("B", { modified: at("2026-12-05T23:30:00Z") }),
        entry("C", { modified: at("2026-12-03T10:00:00Z") }),
      ],
      OPTS,
      { zone: "UTC" },
    );
    expect(list.days.map((d) => [d.day, d.rows.map((r) => r.id)])).toEqual([
      ["2026-12-05", ["B", "A"]],
      ["2026-12-03", ["C"]],
    ]);
    expect(list.days[0]!.rows.map((r) => r.isNew)).toEqual([false, true]);
    // The same instant falls on another day in another zone.
    const seoul = buildRecent([entry("B", { modified: at("2026-12-05T23:30:00Z") })], OPTS, {
      zone: "Asia/Seoul",
    });
    expect(seoul.days[0]!.day).toBe("2026-12-06");
  });

  it("hides trash and archived notes unless asked, and lists trashed notes by trash time", () => {
    const all = [
      entry("A"),
      entry("Arch", { archived: true, modified: at("2026-12-02T00:00:00Z") }),
      entry("T", { trashedAt: at("2026-12-04T12:00:00Z"), modified: at("2026-11-01T00:00:00Z") }),
    ];
    const zone = { zone: "UTC" };
    expect(buildRecent(all, OPTS, zone).days.flatMap((d) => d.rows.map((r) => r.id))).toEqual([
      "A",
    ]);
    const full = buildRecent(all, { ...OPTS, showArchived: true, showTrash: true }, zone);
    expect(full.days.flatMap((d) => d.rows.map((r) => r.id))).toEqual(["T", "Arch", "A"]);
    expect(full.days[0]!.rows[0]).toMatchObject({ trashed: true, isNew: false });
  });

  it("cuts to the limit and reports the total", () => {
    const many = Array.from({ length: 5 }, (_, i) =>
      entry(`N${i}`, { modified: at("2026-12-01T00:00:00Z") + i * 1000 }),
    );
    const list = buildRecent(many, { ...OPTS, limit: 2 }, { zone: "UTC" });
    expect(list.total).toBe(5);
    expect(list.days.flatMap((d) => d.rows.map((r) => r.id))).toEqual(["N4", "N3"]);
  });
});
