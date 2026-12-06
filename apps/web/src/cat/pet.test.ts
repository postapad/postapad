import { describe, expect, it } from "vitest";
import {
  DAY_MS,
  HOUR_MS,
  PORTION,
  advance,
  canPlay,
  canTreat,
  catchUp,
  defaultPet,
  eatBowl,
  fillBowl,
  giveTreat,
  isHungry,
  isShy,
  isStuffed,
  isTired,
  isVeryHungry,
  hideCat,
  isHidden,
  normalizePet,
  showCat,
  petCat,
  placeBowl,
  wantsBowl,
  withNeeds,
  type PetState,
} from "./pet";

const T0 = 1_000_000_000_000;
const base = (o: Partial<PetState> = {}): PetState => ({ ...defaultPet(T0), ...o });

describe("needs over time", () => {
  it("hunger rises 5 per hour while the app is closed, energy 10, affection falls 2 per day", () => {
    const p = catchUp(base({ hunger: 10, energy: 30, affection: 60 }), T0 + 2 * HOUR_MS);
    expect(p.hunger).toBeCloseTo(20);
    expect(p.energy).toBeCloseTo(50);
    expect(p.affection).toBeCloseTo(60 - 4 / 24);
    expect(catchUp(base({ affection: 60 }), T0 + DAY_MS).affection).toBeCloseTo(58);
  });

  it("clamps to 0..100 and the affection floor of 20", () => {
    const p = catchUp(base({ hunger: 90, energy: 95, affection: 21 }), T0 + 5 * DAY_MS);
    expect(p.hunger).toBe(100);
    expect(p.energy).toBe(100);
    expect(p.affection).toBe(20);
    expect(catchUp(base({ affection: 5 }), T0 + 5 * DAY_MS).affection).toBe(5);
  });

  it("limits elapsed time to 7 days and ignores a clock that went backwards", () => {
    const far = catchUp(base({ hunger: 0 }), T0 + 100 * DAY_MS);
    expect(far.hunger).toBe(100);
    expect(catchUp(base({ affection: 100 }), T0 + 100 * DAY_MS).affection).toBeCloseTo(86);
    const back = catchUp(base({ hunger: 40 }), T0 - 3 * HOUR_MS);
    expect(back.hunger).toBe(40);
    expect(back.at).toBe(T0 - 3 * HOUR_MS);
  });

  it("playing drains 15 energy a minute and adds 1 hunger per 30 s; sleeping restores 20 a minute", () => {
    const play = advance(base({ hunger: 40, energy: 60 }), T0 + 60_000, {
      sleeping: false,
      playing: true,
    });
    expect(play.energy).toBeCloseTo(45);
    expect(play.hunger).toBeCloseTo(40 + 5 / 60 + 2);
    const nap = advance(base({ energy: 10 }), T0 + 30_000, { sleeping: true, playing: false });
    expect(nap.energy).toBeCloseTo(20);
    const idle = advance(base({ energy: 50 }), T0 + 60_000, { sleeping: false, playing: false });
    expect(idle.energy).toBe(50);
  });
});

describe("thresholds and gates", () => {
  it("hungry from 35, very hungry from 80, stuffed at 10 or less", () => {
    expect(isHungry(base({ hunger: 34 }))).toBe(false);
    expect(isHungry(base({ hunger: 35 }))).toBe(true);
    expect(isVeryHungry(base({ hunger: 79 }))).toBe(false);
    expect(isVeryHungry(base({ hunger: 80 }))).toBe(true);
    expect(isStuffed(base({ hunger: 10 }))).toBe(true);
    expect(isStuffed(base({ hunger: 11 }))).toBe(false);
  });

  it("is tired below 20 energy and shy at 30 affection or less", () => {
    expect(isTired(base({ energy: 19 }))).toBe(true);
    expect(isTired(base({ energy: 20 }))).toBe(false);
    expect(isShy(base({ affection: 30 }))).toBe(true);
    expect(isShy(base({ affection: 31 }))).toBe(false);
  });

  it("plays only with energy of 20 or more and when not stuffed", () => {
    expect(canPlay(base({ energy: 20, hunger: 50 }))).toBe(true);
    expect(canPlay(base({ energy: 19, hunger: 50 }))).toBe(false);
    expect(canPlay(base({ energy: 80, hunger: 10 }))).toBe(false);
  });
});

describe("the bowl", () => {
  it("is filled once, never overfilled, and only wanted while hungry", () => {
    let p = placeBowl(base({ hunger: 20 }), 0.4);
    expect(p.bowl).toEqual({ x: 0.4, food: false });
    const a = fillBowl(p);
    expect(a.filled).toBe(true);
    p = a.pet;
    expect(fillBowl(p).filled).toBe(false);
    expect(wantsBowl(p)).toBe(false); // hunger 20: the food waits
    expect(wantsBowl({ ...p, hunger: 35 })).toBe(true);
    expect(fillBowl(base()).filled).toBe(false); // no bowl
  });

  it("eating takes 40 hunger, empties the bowl and pleases a hungry cat", () => {
    const p = eatBowl({
      ...placeBowl(base({ hunger: 60, affection: 50 }), 0.5),
      bowl: { x: 0.5, food: true },
    });
    expect(p.hunger).toBe(60 - PORTION);
    expect(p.affection).toBe(55);
    expect(p.bowl?.food).toBe(false);
    const full = eatBowl({ ...base({ hunger: 20, affection: 50 }), bowl: { x: 0.5, food: true } });
    expect(full.hunger).toBe(0);
    expect(full.affection).toBe(50);
  });
});

describe("treats and petting", () => {
  it("takes 5 hunger and gives 3 affection, three per rolling hour, none when stuffed", () => {
    let p = base({ hunger: 50, affection: 40 });
    for (let i = 0; i < 3; i++) {
      const r = giveTreat(p, T0 + i * 1000);
      expect(r.accepted).toBe(true);
      p = r.pet;
    }
    expect(p.hunger).toBe(35);
    expect(p.affection).toBe(49);
    const fourth = giveTreat(p, T0 + 5000);
    expect(fourth.accepted).toBe(false);
    expect(fourth.pet).toBe(p);
    expect(canTreat(p, T0 + HOUR_MS + 1)).toBe(true);
    expect(canTreat(base({ hunger: 10 }), T0)).toBe(false);
  });

  it("petting gives +1 and at most +10 per hour", () => {
    let p = base({ affection: 40 });
    for (let i = 0; i < 15; i++) p = petCat(p, T0 + i * 1000);
    expect(p.affection).toBe(50);
    p = petCat(p, T0 + HOUR_MS + 5000);
    expect(p.affection).toBe(51);
  });
});

describe("normalizing stored data", () => {
  it("falls back to the defaults for junk and other versions", () => {
    for (const raw of [null, 5, "x", [], { v: 2, hunger: 1 }, {}]) {
      expect(normalizePet(raw, T0)).toEqual(defaultPet(T0));
    }
  });

  it("clamps numbers, drops bad fields and keeps a valid bowl", () => {
    const p = normalizePet(
      {
        v: 1,
        hunger: 500,
        energy: -3,
        affection: "high",
        at: T0 + 99 * HOUR_MS,
        treats: [T0 - 10, "x", T0 - 2 * HOUR_MS, null],
        bowl: { x: 7, food: true },
      },
      T0,
    );
    expect(p.hunger).toBe(100);
    expect(p.energy).toBe(0);
    expect(p.affection).toBe(50);
    expect(p.at).toBe(T0);
    expect(p.treats).toEqual([T0 - 10]);
    expect(p.bowl).toEqual({ x: 1, food: true });
    expect(normalizePet({ v: 1, bowl: { x: 0.2 } }, T0).bowl).toBeNull();
  });

  it("normalizes the hide-until time", () => {
    const hid = (v: unknown) => normalizePet({ v: 1, hiddenUntil: v }, T0).hiddenUntil;
    expect(hid(T0 + HOUR_MS)).toBe(T0 + HOUR_MS);
    expect(hid(T0 - 5)).toBe(0);
    expect(hid("soon")).toBe(0);
    expect(hid(NaN)).toBe(0);
    expect(hid(T0 + 99 * HOUR_MS)).toBe(T0 + 24 * HOUR_MS);
    expect(normalizePet({ v: 1 }, T0).hiddenUntil).toBe(0);
  });

  it("hides the cat for an hour and shows it again", () => {
    const h = hideCat(base(), T0);
    expect(h.hiddenUntil).toBe(T0 + HOUR_MS);
    expect(isHidden(h, T0 + HOUR_MS - 1)).toBe(true);
    expect(isHidden(h, T0 + HOUR_MS)).toBe(false);
    expect(showCat(h).hiddenUntil).toBe(0);
  });

  it("withNeeds sets numbers inside the range", () => {
    const p = withNeeds(base(), { hunger: 150, energy: 15 });
    expect(p.hunger).toBe(100);
    expect(p.energy).toBe(15);
  });
});
