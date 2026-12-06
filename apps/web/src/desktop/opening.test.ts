import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OPENING_BIG_READS,
  OPENING_SLOW_MS,
  getOpening,
  reportOpening,
  resetOpening,
  shouldShowOpening,
} from "./opening";

afterEach(() => {
  resetOpening();
  vi.useRealTimers();
});

describe("opening progress", () => {
  it("shows at once for a big read and after a delay for a small one", () => {
    expect(shouldShowOpening({ done: 0, total: OPENING_BIG_READS }, 0, 0)).toBe(true);
    expect(shouldShowOpening({ done: 100, total: 100 + OPENING_BIG_READS - 1 }, 0, 0)).toBe(false);
    expect(shouldShowOpening({ done: 100, total: 200 }, 0, OPENING_SLOW_MS)).toBe(true);
  });

  it("tracks reports, hides a quick open and ends at done == total", () => {
    vi.useFakeTimers();
    reportOpening({ done: 0, total: 5000 }, 0);
    expect(getOpening()).toEqual({ done: 0, total: 5000 });
    reportOpening({ done: 2500, total: 5000 }, 10);
    expect(getOpening()).toEqual({ done: 2500, total: 5000 });
    reportOpening({ done: 5000, total: 5000 }, 20);
    expect(getOpening()).toBeNull();

    reportOpening({ done: 10, total: 100 }, 0);
    expect(getOpening()).toBeNull();
    vi.advanceTimersByTime(OPENING_SLOW_MS);
    expect(getOpening()).toEqual({ done: 10, total: 100 });
  });
});
