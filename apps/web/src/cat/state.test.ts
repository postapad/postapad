import { describe, expect, it } from "vitest";
import {
  BOX_CHANCE,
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
  type TickNeeds,
  EAT_MS,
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
  it("fit pulls a cat that is past the right edge back inside", () => {
    expect(catReducer(initialCat(0, 500), { type: "fit", max: 300 }).x).toBe(300);
    const s = initialCat(0, 100);
    expect(catReducer(s, { type: "fit", max: 300 })).toBe(s);
  });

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

const NEEDS: TickNeeds = {
  hungry: false,
  veryHungry: false,
  stuffed: false,
  tired: false,
  canPlay: true,
  bowlX: 300,
  bowlFood: true,
  pointerX: null,
  toy: null,
  ateApplied: 0,
};
const withNeeds = (n: Partial<TickNeeds>) => ({ needs: { ...NEEDS, ...n } });

describe("cat care", () => {
  it("a hungry cat runs to the bowl and eats; a fed one ignores it", () => {
    const calm = run(initialCat(0, 0), 0, 1500, { roll: 0.9, ...withNeeds({}) });
    expect(calm.goal).toBe("none");
    let s = run(initialCat(0, 0), 0, 500, { roll: 0.9, ...withNeeds({ hungry: true }) });
    expect(s.pose).toBe("run");
    s = run(s, 600, 3000, { roll: 0.9, ...withNeeds({ hungry: true }) });
    expect(s.pose).toBe("eat");
    expect(s.x).toBe(300);
    s = run(s, 3100, 3000 + EAT_MS + 500, {
      roll: 0.9,
      ...withNeeds({ hungry: true, bowlFood: false }),
    });
    expect(s.ate).toBe(1);
  });

  it("a stuffed cat licks, washes, flops, blinks and naps after a meal", () => {
    let s = { ...initialCat(0, 300), ate: 1, fullCheck: true };
    const n = withNeeds({ stuffed: true, bowlFood: false, ateApplied: 1 });
    const poses: string[] = [];
    for (let now = 100; now < 14000; now += 100) {
      s = tick(s, now, { roll: 0.5, ...n });
      if (poses.at(-1) !== s.pose) poses.push(s.pose);
    }
    expect(poses.slice(0, 5)).toEqual(["lick", "groom", "flop", "blink", "sleep"]);
    expect(s.hold).toBe("coma");
    expect(s.napUntil).toBeGreaterThan(14000);
    s = catReducer(s, { type: "activity", now: 14100, roll: 0.9 });
    expect(s.pose).toBe("sleep"); // a food coma is not ended by activity
  });

  it("waits for the meal to be applied before deciding it is stuffed", () => {
    const s = { ...initialCat(0, 300), ate: 1, fullCheck: true };
    const r = tick(s, 100, withNeeds({ stuffed: true, ateApplied: 0 }));
    expect(r.pose).not.toBe("lick");
  });

  it("a tired cat lies down, then sleeps until rested", () => {
    let s = tick(initialCat(0, 100), 100, withNeeds({ tired: true }));
    expect(s.pose).toBe("tired");
    s = tick(s, 5200, withNeeds({ tired: true }));
    expect(s.pose).toBe("sleep");
    s = catReducer(s, { type: "activity", now: 5300, roll: 0.9 });
    expect(s.pose).toBe("sleep");
    s = tick(s, 5400, withNeeds({ tired: false }));
    expect(s.pose).toBe("sit");
  });

  it("a very hungry cat sits by the empty bowl and paws it", () => {
    const n = withNeeds({ veryHungry: true, hungry: true, bowlFood: false });
    const s = run(initialCat(0, 0), 0, 6000, { roll: 0.9, ...n });
    expect([s.pose, s.goal, s.x]).toEqual(["paw", "wait", 300]);
  });

  it("follows the pointer when very hungry and there is no bowl", () => {
    const n = withNeeds({ veryHungry: true, bowlX: null, pointerX: 200 });
    const s = run(initialCat(0, 0), 0, 6000, { roll: 0.9, ...n });
    expect(Math.abs(s.x - 200)).toBeLessThan(25);
  });

  it("ignores the wand when tired or stuffed, and stalks, pounces or jumps when playing", () => {
    const toy = (o: object) => ({
      kind: "wand" as const,
      x: 150,
      h: 0,
      speed: 0,
      still: 0,
      near: true,
      interest: 0,
      ...o,
    });
    const fast = tick(initialCat(0, 0), 100, withNeeds({ bowlX: null, toy: toy({ speed: 400 }) }));
    expect(fast.pose).toBe("run");
    const stalk = tick(initialCat(0, 0), 100, withNeeds({ bowlX: null, toy: toy({ speed: 10 }) }));
    expect(stalk.pose).toBe("crouch");
    const pounce = tick(
      initialCat(0, 0),
      100,
      withNeeds({ bowlX: null, toy: toy({ speed: 10, still: 900 }) }),
    );
    expect([pounce.pose, pounce.goal]).toEqual(["crouch", "none"]);
    const jump = tick(
      initialCat(0, 150 - 60),
      100,
      withNeeds({ bowlX: null, toy: toy({ h: 100 }) }),
    );
    expect(jump.pose).toBe("jump");
    const off = tick(
      initialCat(0, 0),
      100,
      withNeeds({ bowlX: null, canPlay: false, stuffed: true, toy: toy({ speed: 400 }) }),
    );
    expect(off.pose).not.toBe("run");
  });

  it("a treat is eaten where it lies; a refused treat turns the cat away", () => {
    let s = catReducer(initialCat(0, 0), { type: "treat", now: 10, x: 200, accept: true });
    s = run(s, 100, 5000, { roll: 0.9, ...withNeeds({ bowlX: null }) });
    expect(s.treat).toBeNull();
    const no = catReducer(initialCat(0, 0), { type: "treat", now: 10, x: 200, accept: false });
    expect(no.dir).toBe(-1);
    expect(no.treat).toBeNull();
  });
});
