// The cat's needs: pure functions over a plain state value. No DOM, no timers, no storage; callers pass the clock in.
// Every number is computed from timestamps (elapsed time since `at`), so nothing depends on timers firing. The
// numbers are cosmetic: no sickness, no punishment, a neglected cat is just hungry and shy.

export interface Bowl {
  x: number; // fraction of the floor width, 0..1
  food: boolean;
}

export interface PetState {
  v: 1;
  hunger: number; // 0..100, higher is hungrier
  energy: number;
  affection: number;
  at: number; // time the numbers were last brought up to date
  treats: number[]; // times of the treats given in the last hour
  pets: number[]; // times of the pets that counted in the last hour
  bowl: Bowl | null;
  hiddenUntil: number; // 0, or the time until which the cat is hidden ("Hide cat for 1 hour")
}

export const HOUR_MS = 3600_000;
export const DAY_MS = 24 * HOUR_MS;
export const MAX_ELAPSED_MS = 7 * DAY_MS;

export const HUNGRY_AT = 35;
export const VERY_HUNGRY_AT = 80;
export const STUFFED_AT = 10;
export const TIRED_BELOW = 20;
export const BONDED_AT = 70;
export const SHY_AT = 30;
export const AFFECTION_FLOOR = 20;
export const PORTION = 40;
export const TREAT_HUNGER = 5;
export const TREAT_LIMIT = 3;
export const PET_CAP_PER_HOUR = 10;

export const HUNGER_PER_HOUR = 5;
export const HUNGER_PER_PLAY_30S = 1;
export const ENERGY_PLAY_PER_MIN = 15;
export const ENERGY_SLEEP_PER_MIN = 20;
export const ENERGY_AWAY_PER_HOUR = 10;
export const AFFECTION_AWAY_PER_DAY = 2;

export const PET_VERSION = 1;

const clamp = (v: number, lo = 0, hi = 100): number => Math.min(hi, Math.max(lo, v));
const num = (v: unknown, fb: number): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fb;

export function defaultPet(now: number): PetState {
  return {
    v: 1,
    hunger: 30,
    energy: 80,
    affection: 50,
    at: now,
    treats: [],
    pets: [],
    bowl: null,
    hiddenUntil: 0,
  };
}

function times(v: unknown, now: number): number[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((t): t is number => typeof t === "number" && Number.isFinite(t))
    .filter((t) => t <= now + 60_000 && now - t < HOUR_MS)
    .slice(-20);
}

/** A stored hide-until time: only a finite time still in the future (at most a day ahead) counts; anything else is 0. */
export function normalizeHiddenUntil(v: unknown, now: number): number {
  const t = num(v, 0);
  return t > now ? Math.min(t, now + DAY_MS) : 0;
}

/** Reads whatever was stored: unknown or mismatched data gives the defaults, numbers are clamped, bad fields default. */
export function normalizePet(raw: unknown, now: number): PetState {
  if (typeof raw !== "object" || raw === null) return defaultPet(now);
  const o = raw as Record<string, unknown>;
  if (o.v !== PET_VERSION) return defaultPet(now);
  const d = defaultPet(now);
  const b = o.bowl;
  const bowl =
    typeof b === "object" && b !== null && typeof (b as Bowl).food === "boolean"
      ? { x: clamp(num((b as Bowl).x, 0.5), 0, 1), food: (b as Bowl).food }
      : null;
  return {
    v: 1,
    hunger: clamp(num(o.hunger, d.hunger)),
    energy: clamp(num(o.energy, d.energy)),
    affection: clamp(num(o.affection, d.affection)),
    at: Math.min(num(o.at, now), now),
    treats: times(o.treats, now),
    pets: times(o.pets, now),
    bowl,
    hiddenUntil: normalizeHiddenUntil(o.hiddenUntil, now),
  };
}

/** Brings the numbers up to `now` after the app was closed (or the clock jumped). Elapsed time is clamped to 0..7 days. */
export function catchUp(p: PetState, now: number): PetState {
  const el = clamp(now - p.at, 0, MAX_ELAPSED_MS);
  if (el === 0) return { ...p, at: now };
  const h = el / HOUR_MS;
  return {
    ...p,
    hunger: clamp(p.hunger + HUNGER_PER_HOUR * h),
    energy: clamp(p.energy + ENERGY_AWAY_PER_HOUR * h),
    affection:
      p.affection > AFFECTION_FLOOR
        ? Math.max(AFFECTION_FLOOR, p.affection - (AFFECTION_AWAY_PER_DAY * el) / DAY_MS)
        : p.affection,
    treats: p.treats.filter((t) => now - t < HOUR_MS),
    pets: p.pets.filter((t) => now - t < HOUR_MS),
    at: now,
  };
}

export interface LiveMode {
  sleeping: boolean;
  playing: boolean;
}

/** Advances the numbers while the app is open. Hunger always rises; playing drains energy, sleeping restores it. */
export function advance(p: PetState, now: number, m: LiveMode): PetState {
  const el = clamp(now - p.at, 0, MAX_ELAPSED_MS);
  if (el === 0) return p.at === now ? p : { ...p, at: now };
  const min = el / 60_000;
  let hunger = p.hunger + (HUNGER_PER_HOUR * el) / HOUR_MS;
  let energy = p.energy;
  if (m.playing) {
    energy -= ENERGY_PLAY_PER_MIN * min;
    hunger += (HUNGER_PER_PLAY_30S * el) / 30_000;
  } else if (m.sleeping) energy += ENERGY_SLEEP_PER_MIN * min;
  const affection =
    p.affection > AFFECTION_FLOOR
      ? Math.max(AFFECTION_FLOOR, p.affection - (AFFECTION_AWAY_PER_DAY * el) / DAY_MS)
      : p.affection;
  return {
    ...p,
    hunger: clamp(hunger),
    energy: clamp(energy),
    affection,
    treats: p.treats.filter((t) => now - t < HOUR_MS),
    pets: p.pets.filter((t) => now - t < HOUR_MS),
    at: now,
  };
}

export const isHungry = (p: PetState): boolean => p.hunger >= HUNGRY_AT;
export const isVeryHungry = (p: PetState): boolean => p.hunger >= VERY_HUNGRY_AT;
export const isStuffed = (p: PetState): boolean => p.hunger <= STUFFED_AT;
export const isTired = (p: PetState): boolean => p.energy < TIRED_BELOW;
export const isBonded = (p: PetState): boolean => p.affection >= BONDED_AT;
export const isShy = (p: PetState): boolean => p.affection <= SHY_AT;
/** Toys only work with energy to spare and room in the stomach. */
export const canPlay = (p: PetState): boolean => !isTired(p) && !isStuffed(p);
/** Fullness as shown on the status card: the opposite of hunger. */
export const fullness = (p: PetState): number => 100 - p.hunger;

/** Puts a bowl on the floor (or keeps the one there, moving it). It starts empty. */
export function placeBowl(p: PetState, x: number): PetState {
  return { ...p, bowl: { x: clamp(x, 0, 1), food: p.bowl?.food ?? false } };
}
export function moveBowl(p: PetState, x: number): PetState {
  return p.bowl === null ? p : { ...p, bowl: { ...p.bowl, x: clamp(x, 0, 1) } };
}
export function removeBowl(p: PetState): PetState {
  return p.bowl === null ? p : { ...p, bowl: null };
}

/** Clicking the bowl: one portion goes in. A full bowl cannot be overfilled (`filled` is false: shake it). */
export function fillBowl(p: PetState): { pet: PetState; filled: boolean } {
  if (p.bowl === null || p.bowl.food) return { pet: p, filled: false };
  return { pet: { ...p, bowl: { ...p.bowl, food: true } }, filled: true };
}

/** The cat comes to the bowl by itself when it is hungry and there is food. */
export const wantsBowl = (p: PetState): boolean => p.bowl !== null && p.bowl.food && isHungry(p);

/** The cat finished the portion: hunger drops, the bowl empties, being fed while hungry is a small joy. */
export function eatBowl(p: PetState): PetState {
  if (!p.bowl?.food) return p;
  const wasHungry = isHungry(p);
  return {
    ...p,
    hunger: clamp(p.hunger - PORTION),
    affection: clamp(p.affection + (wasHungry ? 5 : 0)),
    bowl: { ...p.bowl, food: false },
  };
}

export const treatsInHour = (p: PetState, now: number): number =>
  p.treats.filter((t) => now - t < HOUR_MS).length;

/** A treat is accepted unless the cat is stuffed or already had its 3 this hour (then it sniffs and turns away). */
export function canTreat(p: PetState, now: number): boolean {
  return !isStuffed(p) && treatsInHour(p, now) < TREAT_LIMIT;
}
export function giveTreat(p: PetState, now: number): { pet: PetState; accepted: boolean } {
  if (!canTreat(p, now)) return { pet: p, accepted: false };
  return {
    pet: {
      ...p,
      hunger: clamp(p.hunger - TREAT_HUNGER),
      affection: clamp(p.affection + 3),
      treats: [...p.treats.filter((t) => now - t < HOUR_MS), now],
    },
    accepted: true,
  };
}

/** Petting: +1 affection, at most +10 per rolling hour. */
export function petCat(p: PetState, now: number): PetState {
  const recent = p.pets.filter((t) => now - t < HOUR_MS);
  if (recent.length >= PET_CAP_PER_HOUR)
    return recent.length === p.pets.length ? p : { ...p, pets: recent };
  return { ...p, affection: clamp(p.affection + 1), pets: [...recent, now] };
}

/** A play session ended (wand, yarn: +5; laser: +2). */
export function finishPlay(p: PetState, amount: number): PetState {
  return { ...p, affection: clamp(p.affection + amount) };
}
/** The cat caught the feather. */
export function catchFeather(p: PetState): PetState {
  return { ...p, affection: clamp(p.affection + 1) };
}

/** Test and reset helper: overwrite some numbers. */
export function withNeeds(
  p: PetState,
  n: Partial<Pick<PetState, "hunger" | "energy" | "affection">>,
): PetState {
  return {
    ...p,
    hunger: clamp(n.hunger ?? p.hunger),
    energy: clamp(n.energy ?? p.energy),
    affection: clamp(n.affection ?? p.affection),
  };
}

/** Hides the cat for an hour from `now`. */
export const hideCat = (p: PetState, now: number): PetState => ({
  ...p,
  hiddenUntil: now + HOUR_MS,
});
export const showCat = (p: PetState): PetState =>
  p.hiddenUntil === 0 ? p : { ...p, hiddenUntil: 0 };
export const isHidden = (p: PetState, now: number): boolean => p.hiddenUntil > now;
