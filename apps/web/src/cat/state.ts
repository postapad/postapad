// Pure state machine for the cat companion. No DOM, no timers, no storage: callers pass the clock, the floor size
// and the random numbers in. Its only input about the user is "the user is active" (a timestamp).

export type CatPose =
  | "sit"
  | "walk"
  | "groom"
  | "stretch"
  | "sleep"
  | "crouch"
  | "pounce"
  | "grumpy"
  | "carried"
  | "eat"
  | "box"
  | "yawn";

export type CatGoal = "none" | "summon" | "bowl" | "box" | "flee" | "pounce";

export interface CatState {
  x: number; // px from the left end of the floor
  dir: 1 | -1;
  pose: CatPose;
  poseUntil: number;
  target: number | null;
  goal: CatGoal;
  lastActivity: number;
  purrUntil: number;
  kneadUntil: number;
  pets: number; // counts pets: a new value restarts the heart animation
  clicks: number[]; // recent click times
  strokes: number[]; // recent direction reversals of the pointer over the cat
  ignoreUntil: number; // clicks are ignored while grumpy
  pounceUntil: number; // cooldown
  pounceTo: number;
  landUntil: number;
  partyUntil: number;
  bowl: number | null; // x of the food bowl
  bowlPending: boolean;
  box: number | null; // x of the cardboard box
  boxPending: boolean;
  boxLeaveAt: number;
}

export type CatEvent =
  | {
      type: "tick";
      now: number;
      dt: number; // ms since the previous tick
      max: number; // furthest x the cat can stand on
      speed: number; // walking speed in px/s
      roll: number;
      roll2: number;
      night: boolean;
      still: boolean; // reduced motion: stay in one place
    }
  | { type: "activity"; now: number; roll: number }
  | { type: "click"; now: number; roll: number }
  | { type: "stroke"; now: number }
  | { type: "grab"; now: number }
  | { type: "drag"; x: number }
  | { type: "drop"; now: number }
  | { type: "wiggle"; now: number; px: number }
  | { type: "dblclick"; now: number; roll: number }
  | { type: "summon"; now: number }
  | { type: "feed"; now: number }
  | { type: "party"; now: number };

export const SLEEP_AFTER_MS = 3 * 60 * 1000;
export const NIGHT_SLEEP_AFTER_MS = 60 * 1000;
export const PURR_MS = 2500;
export const KNEAD_MS = 2500;
export const OVERPET_CLICKS = 8;
export const OVERPET_WINDOW_MS = 4000;
export const GRUMPY_IGNORE_MS = 7000;
export const STROKE_REVERSALS = 4;
export const STROKE_WINDOW_MS = 1500;
export const POUNCE_COOLDOWN_MS = 4000;
export const PARTY_MS = 15000;
export const BOX_CHANCE = 0.05;
export const BOX_STAY_MS = 9000;
export const EAT_MS = 4500;
export const POUNCE_SPEED_FACTOR = 5;
export const FLEE_SPEED_FACTOR = 2.2;
export const WIGGLE_REACH_PX = 220; // pointer wiggles further away than this are ignored (checked by the caller)

export function initialCat(now: number, x = 0): CatState {
  return {
    x,
    dir: 1,
    pose: "sit",
    poseUntil: now + 2000,
    target: null,
    goal: "none",
    lastActivity: now,
    purrUntil: 0,
    kneadUntil: 0,
    pets: 0,
    clicks: [],
    strokes: [],
    ignoreUntil: 0,
    pounceUntil: 0,
    pounceTo: 0,
    landUntil: 0,
    partyUntil: 0,
    bowl: null,
    bowlPending: false,
    box: null,
    boxPending: false,
    boxLeaveAt: 0,
  };
}

/** 0 = quiet, 1 = purring, 2 = purring hard and kneading. */
export function purrLevel(s: CatState, now: number): 0 | 1 | 2 {
  if (s.kneadUntil > now) return 2;
  return s.purrUntil > now ? 1 : 0;
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const busy = (p: CatPose): boolean =>
  p === "carried" ||
  p === "grumpy" ||
  p === "crouch" ||
  p === "pounce" ||
  p === "eat" ||
  p === "box";

function wake(s: CatState, now: number, roll: number): CatState {
  if (s.pose !== "sleep") return s;
  return {
    ...s,
    pose: "sit",
    poseUntil: now + 1500,
    boxPending: s.box === null && roll < BOX_CHANCE,
  };
}

function walkTo(s: CatState, now: number, target: number, goal: CatGoal): CatState {
  return {
    ...s,
    pose: "walk",
    poseUntil: 0,
    target,
    goal,
    dir: target >= s.x ? 1 : -1,
    lastActivity: now,
  };
}

function withTime(s: CatState, now: number): CatState {
  return { ...s, lastActivity: now };
}

function settle(s: CatState, now: number, ms: number): CatState {
  return { ...s, pose: "sit", poseUntil: now + ms, target: null, goal: "none" };
}

function tick(s: CatState, e: Extract<CatEvent, { type: "tick" }>): CatState {
  const { now } = e;
  let n = s;
  if (n.pose === "carried") return n;
  if (n.bowlPending) n = { ...n, bowlPending: false, bowl: clamp(e.roll * e.max, 0, e.max) };
  if (n.boxPending) {
    const bx = clamp(n.x + (n.x < e.max / 2 ? 1 : -1) * (120 + e.roll2 * 160), 0, e.max);
    n = { ...n, boxPending: false, box: bx, boxLeaveAt: 0 };
  }
  if (e.still) {
    // Static poses only: sit, or sleep once idle. Nothing moves.
    const sleepy = now - n.lastActivity >= (e.night ? NIGHT_SLEEP_AFTER_MS : SLEEP_AFTER_MS);
    const pose: CatPose = sleepy ? "sleep" : n.pose === "sleep" ? "sleep" : "sit";
    return pose === n.pose && n.target === null ? n : { ...n, pose, target: null, goal: "none" };
  }
  const limit = e.night ? NIGHT_SLEEP_AFTER_MS : SLEEP_AFTER_MS;
  if (!busy(n.pose) && n.pose !== "sleep" && now - n.lastActivity >= limit) {
    return { ...n, pose: "sleep", poseUntil: 0, target: null, goal: "none" };
  }
  // A bowl or box that appeared pulls the cat over once it is free.
  if (
    n.bowl !== null &&
    n.goal !== "bowl" &&
    (n.pose === "sit" || n.pose === "walk" || n.pose === "groom")
  ) {
    return walkTo(n, now, n.bowl, "bowl");
  }
  if (
    n.box !== null &&
    n.boxLeaveAt === 0 &&
    n.goal !== "box" &&
    n.pose !== "box" &&
    (n.pose === "sit" || n.pose === "groom")
  ) {
    return walkTo(n, now, n.box, "box");
  }
  if (n.purrUntil !== 0 && now >= n.purrUntil && n.kneadUntil <= now) n = { ...n, purrUntil: 0 };
  switch (n.pose) {
    case "sleep":
    case "carried":
      return n;
    case "walk":
    case "pounce": {
      const px =
        (n.pose === "pounce"
          ? e.speed * POUNCE_SPEED_FACTOR
          : n.goal === "flee"
            ? e.speed * FLEE_SPEED_FACTOR
            : e.speed) *
        (e.dt / 1000);
      const t = clamp(n.target ?? (n.goal === "summon" ? e.max / 2 : n.x), 0, e.max);
      const dist = t - n.x;
      if (Math.abs(dist) > px)
        return { ...n, x: clamp(n.x + Math.sign(dist) * px, 0, e.max), dir: dist > 0 ? 1 : -1 };
      const arrived = { ...n, x: t };
      if (n.goal === "bowl" && n.bowl !== null)
        return { ...arrived, pose: "eat", poseUntil: now + EAT_MS, target: null };
      if (n.goal === "box" && n.box !== null)
        return { ...arrived, pose: "box", poseUntil: now + BOX_STAY_MS, target: null };
      if (n.pose === "pounce")
        return { ...settle(arrived, now, 1500), pounceUntil: now + POUNCE_COOLDOWN_MS };
      return settle(arrived, now, 1500 + e.roll * 3000);
    }
    case "eat":
      return now >= n.poseUntil ? { ...settle(n, now, 2500), bowl: null } : n;
    case "box":
      if (now < n.poseUntil) return n;
      return n.boxLeaveAt === 0
        ? { ...n, boxLeaveAt: now + 1500, pose: "sit", poseUntil: now + 1500, goal: "none" }
        : n;
    case "crouch":
      return now >= n.poseUntil
        ? {
            ...n,
            pose: "pounce",
            target: clamp(n.pounceTo, 0, e.max),
            goal: "pounce",
            dir: n.pounceTo >= n.x ? 1 : -1,
          }
        : n;
    case "grumpy":
      if (now < n.poseUntil) return n;
      return walkTo(n, now, n.x < e.max / 2 ? e.max : 0, "flee");
    case "yawn":
      return now >= n.poseUntil ? settle(n, now, 2000) : n;
    case "sit":
    case "groom":
    case "stretch": {
      if (n.box !== null && n.pose === "sit" && n.boxLeaveAt !== 0 && now >= n.boxLeaveAt)
        n = { ...n, box: null, boxLeaveAt: 0 };
      if (now < n.poseUntil) return n;
      if (e.roll < 0.4) return walkTo(n, now, e.roll2 * e.max, "none");
      if (e.roll < 0.6) return { ...n, pose: "groom", poseUntil: now + 2600, target: null };
      if (e.roll < 0.72) return { ...n, pose: "stretch", poseUntil: now + 2000, target: null };
      return { ...n, pose: "sit", poseUntil: now + 2500 + e.roll2 * 2000 };
    }
  }
}

export function catReducer(s: CatState, e: CatEvent): CatState {
  switch (e.type) {
    case "tick":
      return tick(s, e);
    case "activity":
      return wake(withTime(s, e.now), e.now, e.roll);
    case "click": {
      if (e.now < s.ignoreUntil || s.pose === "carried") return s;
      const clicks = [...s.clicks, e.now].slice(-OVERPET_CLICKS);
      if (clicks.length >= OVERPET_CLICKS && e.now - clicks[0]! <= OVERPET_WINDOW_MS) {
        return {
          ...withTime(s, e.now),
          clicks: [],
          pose: "grumpy",
          poseUntil: e.now + 1800,
          ignoreUntil: e.now + GRUMPY_IGNORE_MS,
          purrUntil: 0,
          kneadUntil: 0,
          target: null,
          goal: "none",
        };
      }
      // A sleeping cat purrs in its sleep; a double-click or other activity wakes it.
      return { ...withTime(s, e.now), clicks, purrUntil: e.now + PURR_MS, pets: s.pets + 1 };
    }
    case "stroke": {
      if (busy(s.pose) || s.pose === "sleep" || e.now < s.ignoreUntil) return s;
      const strokes = [...s.strokes, e.now].filter((t) => e.now - t <= STROKE_WINDOW_MS);
      if (strokes.length >= STROKE_REVERSALS) {
        return {
          ...withTime(s, e.now),
          strokes: [],
          purrUntil: e.now + KNEAD_MS,
          kneadUntil: e.now + KNEAD_MS,
        };
      }
      return { ...s, strokes };
    }
    case "grab":
      return { ...withTime(s, e.now), pose: "carried", target: null, goal: "none", poseUntil: 0 };
    case "drag":
      return s.pose === "carried" ? { ...s, x: e.x } : s;
    case "drop":
      return s.pose === "carried"
        ? { ...settle(s, e.now, 2000), landUntil: e.now + 450, lastActivity: e.now }
        : s;
    case "wiggle": {
      if (e.now < s.pounceUntil || e.now < s.ignoreUntil || busy(s.pose) || s.pose === "sleep")
        return s;
      return {
        ...withTime(s, e.now),
        pose: "crouch",
        poseUntil: e.now + 900,
        target: null,
        goal: "none",
        pounceTo: e.px,
        dir: e.px >= s.x ? 1 : -1,
      };
    }
    case "dblclick":
      return s.pose === "sleep"
        ? {
            ...withTime(s, e.now),
            pose: "yawn",
            poseUntil: e.now + 2600,
            boxPending: s.box === null && e.roll < BOX_CHANCE,
          }
        : s;
    case "summon":
      return s.pose === "carried"
        ? s
        : { ...withTime(s, e.now), pose: "walk", poseUntil: 0, target: null, goal: "summon" };
    case "feed":
      return s.pose === "carried"
        ? s
        : {
            ...withTime(s, e.now),
            bowlPending: true,
            bowl: null,
            ignoreUntil: s.ignoreUntil,
            pose: s.pose === "sleep" ? "sit" : s.pose,
          };
    case "party":
      return { ...withTime(s, e.now), partyUntil: e.now + PARTY_MS };
  }
}
