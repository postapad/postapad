import { describe, expect, it } from "vitest";
import { forgetEntry, sanitizeEntries, touchEntry } from "./store";

describe("recent vaults", () => {
  it("drops malformed entries and duplicate ids", () => {
    const good = { id: "abc_-1", path: "C:\\V", name: "V", lastOpenedAt: 5 };
    const list = sanitizeEntries([
      good,
      { ...good },
      { ...good, id: "bad id" },
      { ...good, id: "x", path: "" },
      null,
      "s",
      { ...good, id: "y", lastOpenedAt: "now" },
    ]);
    expect(list).toEqual([good]);
    expect(sanitizeEntries({})).toEqual([]);
  });
  it("keeps the id of a known path and moves it to the front", () => {
    let n = 0;
    const make = () => `id${String(++n)}`;
    const a = touchEntry([], "C:\\A", "A", 1, make, true);
    const b = touchEntry(a.list, "C:\\B", "B", 2, make, true);
    const again = touchEntry(b.list, "c:\\a", "A", 3, make, true);
    expect(again.entry.id).toBe(a.entry.id);
    expect(again.list.map((e) => e.name)).toEqual(["A", "B"]);
    expect(forgetEntry(again.list, a.entry.id).map((e) => e.name)).toEqual(["B"]);
  });
});
