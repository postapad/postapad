import { describe, expect, it } from "vitest";
import {
  BOX_CHANCE,
  EAT_MS,
  GRUMPY_IGNORE_MS,
  NIGHT_SLEEP_AFTER_MS,
  PARTY_MS,
  PURR_MS,
  SLEEP_AFTER_MS,
  catReducer,
  initialCat,
  purrLevel,
  type CatEvent,
  type CatState,
} from "./state";

const MAX = 400;
const tick = (s: CatState, now: number, o: Partial<Extract<CatEvent, { type: "tick" }>> = {}) =>
  catReducer(s, {
    type: "tick",
    now,
    dt: 100,
    max: MAX,
    speed: 100,
    roll: 0.9,
    roll2: 0.5,
    night: false,
    still: false,
    ...o,
  });
const run = (s: CatState, from: number, to: number, o = {}) => {
  for (let t = from; t <= to; t += 100) s = tick(s, t, o);
  return s;
};

describe("cat state machine", () => {
  it("starts sitting and wanders with a low roll", () => {
    let s = initialCat(0, 100);
    expect(s.pose).toBe("sit");
    s = tick(s, 2000, { roll: 0.1, roll2: 1 });
    expect(s.pose).toBe("walk");
    expect(s.dir).toBe(1);
    s = run(s, 2100, 6000, { roll: 0.1, roll2: 1 });
    expect(s.x).toBe(MAX);
  });

  it("grooms and stretches on other rolls", () => {
    expect(tick(initialCat(0), 2000, { roll: 0.5 }).pose).toBe("groom");
    expect(tick(initialCat(0), 2000, { roll: 0.65 }).pose).toBe("stretch");
  });

  it("walks left facing left", () => {
    const s = tick({ ...initialCat(0, 300) }, 2000, { roll: 0.1, roll2: 0 });
    expect(s.dir).toBe(-1);
    expect(tick(s, 2100).x).toBeLessThan(300);
  });

  it("sleeps after 3 minutes, sooner at night, and wakes on activity", () => {
    let s = tick(initialCat(0), SLEEP_AFTER_MS - 1);
    expect(s.pose).not.toBe("sleep");
    s = tick(s, SLEEP_AFTER_MS);
    expect(s.pose).toBe("sleep");
    expect(tick(initialCat(0), NIGHT_SLEEP_AFTER_MS, { night: true }).pose).toBe("sleep");
    s = catReducer(s, { type: "activity", now: SLEEP_AFTER_MS + 5, roll: 0.9 });
    expect(s.pose).toBe("sit");
  });

  it("stays still with reduced motion", () => {
    const s = run(initialCat(0, 50), 0, 10000, { still: true, roll: 0.1 });
    expect([s.pose, s.x]).toEqual(["sit", 50]);
    expect(tick(s, SLEEP_AFTER_MS, { still: true }).pose).toBe("sleep");
  });

  it("petting purrs and counts", () => {
    const s = catReducer(initialCat(0), { type: "click", now: 100, roll: 0.9 });
    expect(purrLevel(s, 101)).toBe(1);
    expect(s.pets).toBe(1);
    expect(purrLevel(tick(s, 100 + PURR_MS), 100 + PURR_MS)).toBe(0);
  });

  it("stroking back and forth purrs harder", () => {
    let s = initialCat(0);
    for (let i = 0; i < 4; i++) s = catReducer(s, { type: "stroke", now: 100 + i * 200 });
    expect(purrLevel(s, 1000)).toBe(2);
  });

  it("slow strokes do not count", () => {
    let s = initialCat(0);
    for (let i = 0; i < 6; i++) s = catReducer(s, { type: "stroke", now: i * 1000 });
    expect(purrLevel(s, 5001)).toBe(0);
  });

  it("can be picked up, dragged and dropped on its feet", () => {
    let s = catReducer(initialCat(0), { type: "grab", now: 10 });
    expect(s.pose).toBe("carried");
    s = catReducer(s, { type: "drag", x: 222 });
    expect(tick(s, 5000).x).toBe(222);
    s = catReducer(s, { type: "drop", now: 6000 });
    expect([s.pose, s.x]).toEqual(["sit", 222]);
    expect(s.landUntil).toBeGreaterThan(6000);
  });

  it("gets grumpy after rapid clicks, walks away and ignores clicks", () => {
    let s = initialCat(0, 50);
    for (let i = 0; i < 8; i++) s = catReducer(s, { type: "click", now: 100 + i * 100, roll: 0.9 });
    expect(s.pose).toBe("grumpy");
    const during = catReducer(s, { type: "click", now: 1000, roll: 0.9 });
    expect(during).toBe(s);
    s = tick(s, 3000);
    expect(s.pose).toBe("walk");
    expect(s.target).toBe(MAX);
    expect(
      catReducer(s, { type: "click", now: 100 + GRUMPY_IGNORE_MS + 700, roll: 0.9 }).pets,
    ).toBe(8);
  });

  it("slow clicks never make it grumpy", () => {
    let s = initialCat(0);
    for (let i = 0; i < 12; i++) s = catReducer(s, { type: "click", now: i * 1000, roll: 0.9 });
    expect(s.pose).not.toBe("grumpy");
  });

  it("crouches then pounces toward a wiggling pointer", () => {
    let s = catReducer(initialCat(0, 10), { type: "wiggle", now: 100, px: 300 });
    expect(s.pose).toBe("crouch");
    s = tick(s, 1100);
    expect(s.pose).toBe("pounce");
    s = run(s, 1200, 3000);
    expect(s.x).toBe(300);
    expect(s.pose).toBe("sit");
    expect(catReducer(s, { type: "wiggle", now: 3100, px: 10 }).pose).toBe("sit"); // cooldown
  });

  it("a double-click wakes a sleeping cat with a yawn", () => {
    const sleeping = tick(initialCat(0), SLEEP_AFTER_MS);
    const s = catReducer(sleeping, { type: "dblclick", now: SLEEP_AFTER_MS + 1, roll: 0.9 });
    expect(s.pose).toBe("yawn");
    expect(catReducer(initialCat(0), { type: "dblclick", now: 1, roll: 0.9 }).pose).toBe("sit");
  });

  it("party lasts 15 seconds", () => {
    expect(catReducer(initialCat(0), { type: "party", now: 100 }).partyUntil).toBe(100 + PARTY_MS);
  });

  it("walks to the middle when summoned", () => {
    let s = catReducer(initialCat(0, 0), { type: "summon", now: 10 });
    s = run(s, 100, 5000);
    expect(s.x).toBe(MAX / 2);
    expect(s.pose).toBe("sit");
  });

  it("eats from a bowl that appears, then the bowl goes", () => {
    let s = catReducer(initialCat(0, 0), { type: "feed", now: 10 });
    s = tick(s, 100, { roll: 0.5 });
    expect(s.bowl).toBe(MAX * 0.5);
    s = run(s, 200, 6000);
    expect(s.pose).toBe("eat");
    s = run(s, 6100, 6100 + EAT_MS);
    expect(s.bowl).toBeNull();
    expect(s.pose).toBe("sit");
  });

  it("sometimes hops into a box after waking, then leaves it", () => {
    let s = tick(initialCat(0), SLEEP_AFTER_MS);
    s = catReducer(s, { type: "activity", now: SLEEP_AFTER_MS + 1, roll: BOX_CHANCE / 2 });
    expect(s.boxPending).toBe(true);
    const t0 = SLEEP_AFTER_MS + 100;
    s = tick(s, t0, { roll: 0.9 });
    expect(s.box).not.toBeNull();
    s = run(s, t0 + 100, t0 + 8000);
    expect(s.pose).toBe("box");
    s = run(s, t0 + 8100, t0 + 30000, { roll: 0.9 });
    expect(s.box).toBeNull();
    expect(s.pose).not.toBe("box");
    const none = catReducer(tick(initialCat(0), SLEEP_AFTER_MS), {
      type: "activity",
      now: SLEEP_AFTER_MS + 1,
      roll: 0.5,
    });
    expect(none.boxPending).toBe(false);
  });

  it("does not mutate its input", () => {
    const s = initialCat(0);
    const copy = JSON.stringify(s);
    catReducer(s, { type: "click", now: 1, roll: 0 });
    tick(s, 5000, { roll: 0.1 });
    expect(JSON.stringify(s)).toBe(copy);
  });
});
