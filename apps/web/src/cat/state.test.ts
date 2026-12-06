import { describe, expect, it } from "vitest";
import {
  BUBBLE_MS,
  PURR_MS,
  SLEEP_AFTER_MS,
  WATCH_MS,
  catReducer,
  initialCat,
  LINE_COUNT,
} from "./state";

describe("cat state machine", () => {
  it("starts sitting", () => {
    expect(initialCat(0).pose).toBe("sitting");
  });

  it("falls asleep after 3 minutes without activity", () => {
    let s = initialCat(0);
    s = catReducer(s, { type: "tick", now: SLEEP_AFTER_MS - 1 });
    expect(s.pose).toBe("sitting");
    s = catReducer(s, { type: "tick", now: SLEEP_AFTER_MS });
    expect(s.pose).toBe("sleeping");
  });

  it("activity postpones sleep and wakes a sleeping cat", () => {
    let s = catReducer(initialCat(0), { type: "activity", now: 100_000, typing: false });
    s = catReducer(s, { type: "tick", now: SLEEP_AFTER_MS });
    expect(s.pose).toBe("sitting");
    s = catReducer(s, { type: "tick", now: 100_000 + SLEEP_AFTER_MS });
    expect(s.pose).toBe("sleeping");
    s = catReducer(s, { type: "activity", now: 400_000, typing: false });
    expect(s.pose).toBe("sitting");
  });

  it("watches while typing, then settles", () => {
    let s = catReducer(initialCat(0), { type: "activity", now: 1000, typing: true });
    expect(s.pose).toBe("watching");
    s = catReducer(s, { type: "tick", now: 1000 + WATCH_MS - 1 });
    expect(s.pose).toBe("watching");
    s = catReducer(s, { type: "tick", now: 1000 + WATCH_MS });
    expect(s.pose).toBe("sitting");
  });

  it("typing wakes a sleeping cat straight into watching", () => {
    let s = catReducer(initialCat(0), { type: "tick", now: SLEEP_AFTER_MS });
    s = catReducer(s, { type: "activity", now: SLEEP_AFTER_MS + 5, typing: true });
    expect(s.pose).toBe("watching");
  });

  it("a pointer press does not make the cat watch", () => {
    const s = catReducer(initialCat(0), { type: "activity", now: 10, typing: false });
    expect(s.pose).toBe("sitting");
  });

  it("petting purrs, wakes the cat and sometimes speaks", () => {
    let s = catReducer(initialCat(0), { type: "tick", now: SLEEP_AFTER_MS });
    s = catReducer(s, { type: "pet", now: 500_000, roll: 0.1, pick: 3 });
    expect(s.pose).toBe("sitting");
    expect(s.purrUntil).toBe(500_000 + PURR_MS);
    expect(s.bubble).toBe(3);
    const quiet = catReducer(s, { type: "pet", now: 500_100, roll: 0.9, pick: 3 });
    expect(quiet.bubble).toBeNull();
  });

  it("clamps the picked line and clears purr and bubble over time", () => {
    let s = catReducer(initialCat(0), { type: "pet", now: 0, roll: 0, pick: 99 });
    expect(s.bubble).toBe(LINE_COUNT - 1);
    s = catReducer(s, { type: "tick", now: PURR_MS });
    expect(s.purrUntil).toBe(0);
    expect(s.bubble).toBe(LINE_COUNT - 1);
    s = catReducer(s, { type: "tick", now: BUBBLE_MS });
    expect(s.bubble).toBeNull();
  });

  it("does not mutate its input", () => {
    const s = initialCat(0);
    const copy = { ...s };
    catReducer(s, { type: "pet", now: 1, roll: 0, pick: 0 });
    expect(s).toEqual(copy);
  });
});
