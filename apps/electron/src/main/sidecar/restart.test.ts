import { describe, expect, it } from "vitest";
import { CRASH_WINDOW_MS, RestartPolicy } from "./restart";

describe("restart policy", () => {
  it("backs off 1, 2, 4, 8 s and stops at the fifth crash within ten minutes", () => {
    const p = new RestartPolicy();
    const delays = [0, 1, 2, 3].map((i) => p.onCrash(1000 + i, 101));
    expect(delays).toEqual([1, 2, 4, 8].map((s) => ({ action: "restart", delayMs: s * 1000 })));
    expect(p.onCrash(1010, null)).toEqual({ action: "stop", reason: "too-many-crashes" });
  });
  it("forgets old crashes and starts the backoff over after a healthy start", () => {
    const p = new RestartPolicy();
    p.onCrash(0, 101);
    p.onCrash(1, 101);
    p.onHealthy();
    expect(p.onCrash(CRASH_WINDOW_MS + 5, 101)).toEqual({ action: "restart", delayMs: 1000 });
  });
  it("caps the delay at 30 s", () => {
    const p = new RestartPolicy();
    const last = [0, 1, 2, 3].map((i) => p.onCrash(i * CRASH_WINDOW_MS, 101)).at(-1);
    expect(last).toEqual({ action: "restart", delayMs: 8000 });
    for (let i = 4; i < 9; i++) p.onCrash(i * CRASH_WINDOW_MS, 101);
    expect(p.onCrash(9 * CRASH_WINDOW_MS, 101)).toEqual({ action: "restart", delayMs: 30_000 });
  });
  it("never restarts after exit codes 2, 3 and 4", () => {
    for (const code of [2, 3, 4]) {
      expect(new RestartPolicy().onCrash(0, code)).toEqual({ action: "stop", reason: "exit-code" });
    }
  });
});
