import { describe, expect, it } from "vitest";
import { addDays, nextDue, parseRecurrence, recurrenceInLine, stepDay } from "./recurrence";

describe("recurrence rule", () => {
  it("parses every [N] unit [when done]", () => {
    expect(parseRecurrence("every day")).toEqual({ every: 1, unit: "day", whenDone: false });
    expect(parseRecurrence("every 2 weeks")).toEqual({ every: 2, unit: "week", whenDone: false });
    expect(parseRecurrence("every 3 months when done")).toEqual({
      every: 3,
      unit: "month",
      whenDone: true,
    });
    for (const bad of [
      "every",
      "every 0 days",
      "every tuesday",
      "every 2",
      "each week",
      "every dayss",
    ]) {
      expect(parseRecurrence(bad)).toBeNull();
    }
  });
  it("reads the rule between the sign and the next mark", () => {
    expect(recurrenceInLine("- [ ] a 🔁 every week 📅 2026-12-10")?.unit).toBe("week");
    expect(recurrenceInLine("- [ ] a 🔁️ every year")?.unit).toBe("year");
    expect(recurrenceInLine("a🔁 every week")).toBeNull();
  });
  it("steps dates with clamping", () => {
    const m = { every: 1, unit: "month", whenDone: false } as const;
    expect(stepDay("2026-01-31", m)).toBe("2026-02-28");
    expect(stepDay("2026-12-15", m)).toBe("2027-01-15");
    expect(stepDay("2024-02-29", { every: 1, unit: "year", whenDone: false })).toBe("2025-02-28");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(
      nextDue("2026-12-10T09:00:00+09:00", { every: 1, unit: "week", whenDone: false }, null),
    ).toBe("2026-12-17T09:00:00+09:00");
  });
});
