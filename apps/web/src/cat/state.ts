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
  | "yawn"
  | "run"
  | "flop"
  | "paw"
  | "jump"
  | "tired"
  | "blink"
  | "lick";

export type CatGoal =
  | "none"
  | "summon"
  | "bowl"
  | "box"
  | "flee"
  | "pounce"
  | "treat"
  | "wait" // very hungry: sits by the empty bowl
  | "follow" // very hungry with no bowl: follows the pointer
  | "chase"
  | "stalk"
  | "bat";

/** What the cat needs from the outside world this tick (all derived by the caller from the pet state and the toys). */
export interface ToyIn {
  kind: "wand" | "laser" | "ball";
  x: number; // floor px of the toy's centre
  h: number; // height above the floor (the wand's feather), else 0
  speed: number; // px/s
  still: number; // ms the toy has not moved
  near: boolean; // the pointer is in the floor band (wand, laser)
  interest: number; // ball: batting turns left
}
export interface TickNeeds {
  hungry: boolean;
  veryHungry: boolean;
  stuffed: boolean;
  tired: boolean;
  canPlay: boolean;
  bowlX: number | null; // the x the cat stands at to eat from the bowl, or null without a bowl
  bowlFood: boolean;
  pointerX: number | null; // cat x that would put the cat under the pointer, when it is near the floor
  toy: ToyIn | null;
  ateApplied: number; // meals the caller has already applied to the needs
}
const NONE: TickNeeds = {
  hungry: false,
  veryHungry: false,
  stuffed: false,
  tired: false,
  canPlay: true,
  bowlX: null,
  bowlFood: false,
  pointerX: null,
  toy: null,
  ateApplied: Infinity,
};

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
  ate: number; // meals finished at the bowl (the caller applies each to the needs)
  eatKind: "none" | "bowl" | "treat";
  treat: number | null; // x of a treat on the floor
  fullCheck: boolean; // a meal just ended: see whether the cat is stuffed
  fullStage: 0 | 1 | 2 | 3 | 4; // lick lips, wash face, belly-up flop, slow blink, then the food-coma nap
  hold: "none" | "coma" | "tired"; // a sleep that activity does not end
  napUntil: number;
  lazyUntil: number;
  bats: number; // counts bats at the yarn ball
  batDir: 1 | -1;
  catches: number; // counts catches of the feather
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
      needs?: TickNeeds;
    }
  | { type: "activity"; now: number; roll: number }
  | { type: "click"; now: number; roll: number }
  | { type: "stroke"; now: number }
  | { type: "grab"; now: number }
  | { type: "drag"; x: number }
  | { type: "fit"; max: number } // the floor got narrower: keep the cat inside
  | { type: "drop"; now: number }
  | { type: "wiggle"; now: number; px: number }
  | { type: "dblclick"; now: number; roll: number }
  | { type: "summon"; now: number }
  | { type: "treat"; now: number; x: number; accept: boolean }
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
    ate: 0,
    eatKind: "none",
    treat: null,
    fullCheck: false,
    fullStage: 0,
    hold: "none",
    napUntil: 0,
    lazyUntil: 0,
    bats: 0,
    batDir: 1,
    catches: 0,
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
  p === "run" ||
  p === "jump" ||
  p === "box";

function wake(s: CatState, now: number, roll: number): CatState {
  if (s.pose !== "sleep" || s.hold !== "none") return s;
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

const FULL_MS = [0, 1800, 2400, 3000, 2400] as const;
export const RUN_FACTOR = 3;
export const TREAT_EAT_MS = 1800;
export const COMA_MIN_MS = 2 * 60 * 1000;
export const COMA_SPAN_MS = 3 * 60 * 1000;
export const LAZY_COOLDOWN_MS = 20000;

function goTo(s: CatState, now: number, target: number, goal: CatGoal, pose: CatPose): CatState {
  return {
    ...s,
    pose,
    poseUntil: 0,
    target,
    goal,
    dir: target >= s.x ? 1 : -1,
    lastActivity: now,
  };
}

/** Keeps going toward `target` in `pose` for `goal` (starts it when the cat is doing something else). */
function steer(
  n: CatState,
  e: Extract<CatEvent, { type: "tick" }>,
  target: number,
  goal: CatGoal,
  pose: CatPose,
  factor: number,
): CatState {
  if (n.pose !== pose || n.goal !== goal) return goTo(n, e.now, target, goal, pose);
  const px = e.speed * factor * (e.dt / 1000);
  const d = target - n.x;
  if (Math.abs(d) > px)
    return { ...n, x: n.x + Math.sign(d) * px, dir: d >= 0 ? 1 : -1, target, lastActivity: e.now };
  return { ...n, x: target, target };
}

/** x the cat stands at so that its head is over `cx` (the head is at 78% of the width facing right, 22% facing left). */
export function standAt(cx: number, width: number, dir: 1 | -1): number {
  return cx - width * (dir === 1 ? 0.78 : 0.22);
}

function fullNext(n: CatState, now: number, roll: number): CatState {
  switch (n.fullStage) {
    case 1:
      return { ...n, pose: "groom", fullStage: 2, poseUntil: now + FULL_MS[2] };
    case 2:
      return { ...n, pose: "flop", fullStage: 3, poseUntil: now + FULL_MS[3] };
    case 3:
      return { ...n, pose: "blink", fullStage: 4, poseUntil: now + FULL_MS[4] };
    default:
      return {
        ...n,
        pose: "sleep",
        fullStage: 0,
        hold: "coma",
        napUntil: now + COMA_MIN_MS + roll * COMA_SPAN_MS,
        poseUntil: 0,
      };
  }
}

const idlePose = (n: CatState): boolean =>
  n.fullStage === 0 &&
  (n.pose === "sit" ||
    n.pose === "groom" ||
    n.pose === "stretch" ||
    (n.pose === "walk" && (n.goal === "none" || n.goal === "follow")));
const playing = (n: CatState): boolean =>
  (n.pose === "run" && n.goal === "chase") || (n.pose === "crouch" && n.goal === "stalk");

/** Things that must happen in every mode, also with reduced motion. Returns the new state, or null to carry on. */
function common(
  n: CatState,
  e: Extract<CatEvent, { type: "tick" }>,
  nd: TickNeeds,
): CatState | null {
  const { now } = e;
  if (n.pose === "sleep") {
    if (n.hold === "coma" && now >= n.napUntil)
      return { ...n, hold: "none", pose: "sit", poseUntil: now + 1500, lastActivity: now };
    if (n.hold === "tired" && !nd.tired)
      return { ...n, hold: "none", pose: "sit", poseUntil: now + 1500, lastActivity: now };
    return n;
  }
  if (n.pose === "eat" && now >= n.poseUntil) {
    return n.eatKind === "bowl"
      ? { ...settle(n, now, 1500), ate: n.ate + 1, fullCheck: true, eatKind: "none" }
      : { ...settle(n, now, 1500), treat: null, eatKind: "none" };
  }
  if (n.fullCheck && nd.ateApplied >= n.ate && n.pose !== "eat") {
    if (nd.stuffed && n.pose !== "carried")
      return {
        ...n,
        fullCheck: false,
        fullStage: 1,
        pose: "lick",
        poseUntil: now + FULL_MS[1],
        target: null,
        goal: "none",
      };
    return { ...n, fullCheck: false };
  }
  if (n.fullStage > 0 && now >= n.poseUntil) return fullNext(n, now, e.roll);
  if (n.pose === "tired") {
    if (!nd.tired) return settle(n, now, 1500);
    if (now >= n.poseUntil) return { ...n, pose: "sleep", hold: "tired", poseUntil: 0 };
    return n;
  }
  return null;
}

function play(n: CatState, e: Extract<CatEvent, { type: "tick" }>, toy: ToyIn): CatState | null {
  const { now } = e;
  const w = e.speed / 0.9;
  const head = n.x + w * (n.dir === 1 ? 0.78 : 0.22);
  const dist = toy.x - head;
  const dirTo: 1 | -1 = dist >= 0 ? 1 : -1;
  if (toy.kind === "ball") {
    const target = clamp(standAt(toy.x, w, dirTo), 0, e.max);
    if (Math.abs(target - n.x) < 10)
      return {
        ...n,
        x: target,
        dir: dirTo,
        pose: "paw",
        goal: "bat",
        target: null,
        poseUntil: now + 450,
        bats: n.bats + 1,
        batDir: dirTo,
      };
    return steer(n, e, target, "chase", "run", RUN_FACTOR);
  }
  if (!toy.near) return null;
  if (
    toy.kind === "wand" &&
    toy.h > w * 0.45 &&
    toy.h < w * 2 &&
    Math.abs(toy.x - (n.x + w / 2)) < w * 0.7 &&
    now >= n.pounceUntil
  )
    return {
      ...n,
      pose: "jump",
      poseUntil: now + 800,
      pounceUntil: now + 2200,
      target: null,
      goal: "none",
      catches: e.roll2 < 0.3 ? n.catches + 1 : n.catches,
    };
  const slow = toy.speed < 80;
  if (
    slow &&
    toy.still >= 600 &&
    Math.abs(dist) < w * 2.5 &&
    Math.abs(dist) > w * 0.25 &&
    now >= n.pounceUntil
  )
    return {
      ...n,
      pose: "crouch",
      poseUntil: now + 700,
      target: null,
      goal: "none",
      pounceTo: clamp(standAt(toy.x, w, dirTo), 0, e.max),
      dir: dirTo,
      lastActivity: now,
    };
  if (n.pose === "crouch" && n.goal === "none") return n; // about to pounce
  if (slow) {
    if (Math.abs(dist) < w * 0.25) return null;
    return {
      ...steer(n, e, clamp(standAt(toy.x, w, dirTo), 0, e.max), "stalk", "crouch", 0.3),
      dir: dirTo,
    };
  }
  const target = clamp(standAt(toy.x, w, dirTo), 0, e.max);
  if (Math.abs(target - n.x) < 10) return { ...settle(n, now, 400), dir: dirTo };
  return steer(n, e, target, "chase", "run", RUN_FACTOR);
}

function tick(s: CatState, e: Extract<CatEvent, { type: "tick" }>): CatState {
  const { now } = e;
  const nd = e.needs ?? NONE;
  let n = s;
  if (n.pose === "carried") return n;
  if (n.boxPending) {
    const bx = clamp(n.x + (n.x < e.max / 2 ? 1 : -1) * (120 + e.roll2 * 160), 0, e.max);
    n = { ...n, boxPending: false, box: bx, boxLeaveAt: 0 };
  }
  const c = common(n, e, nd);
  if (c) return c;
  const toy =
    nd.toy !== null && nd.canPlay && (nd.toy.kind === "ball" ? nd.toy.interest > 0 : true)
      ? nd.toy
      : null;
  if (e.still) {
    // Static poses only: nothing moves. The bowl and the treat still count: the cat simply appears there.
    if (n.pose === "eat" || n.fullStage > 0 || n.pose === "tired") return n;
    if (n.treat !== null && n.eatKind === "none")
      return {
        ...n,
        x: clamp(n.treat, 0, e.max),
        pose: "eat",
        eatKind: "treat",
        poseUntil: now + TREAT_EAT_MS,
        target: null,
        goal: "none",
      };
    if (nd.hungry && nd.bowlFood && nd.bowlX !== null)
      return {
        ...n,
        x: clamp(nd.bowlX, 0, e.max),
        dir: 1,
        pose: "eat",
        eatKind: "bowl",
        poseUntil: now + EAT_MS,
        target: null,
        goal: "none",
      };
    if (nd.tired) return { ...n, pose: "tired", poseUntil: now + 3000, target: null, goal: "none" };
    if (nd.veryHungry && nd.bowlX !== null && !nd.bowlFood)
      return {
        ...n,
        x: clamp(nd.bowlX, 0, e.max),
        dir: 1,
        pose: "paw",
        goal: "wait",
        target: null,
      };
    const sleepy = now - n.lastActivity >= (e.night ? NIGHT_SLEEP_AFTER_MS : SLEEP_AFTER_MS);
    const pose: CatPose = sleepy ? "sleep" : "sit";
    const dir = toy?.kind === "wand" || toy?.kind === "laser" ? (toy.x >= n.x ? 1 : -1) : n.dir;
    return pose === n.pose && n.target === null && dir === n.dir
      ? n
      : { ...n, pose, dir, target: null, goal: "none" };
  }
  const limit = e.night ? NIGHT_SLEEP_AFTER_MS : SLEEP_AFTER_MS;
  if (
    !busy(n.pose) &&
    n.pose !== "sleep" &&
    n.pose !== "paw" &&
    n.fullStage === 0 &&
    now - n.lastActivity >= limit
  ) {
    return { ...n, pose: "sleep", poseUntil: 0, target: null, goal: "none" };
  }
  // Not playing any more (the toy went away, or the cat ran out of energy): stop chasing.
  if (playing(n) && toy === null) n = settle(n, now, 800);
  // Needs and toys pull the cat over once it is free.
  if (idlePose(n) || playing(n)) {
    if (nd.tired)
      return {
        ...n,
        pose: "tired",
        poseUntil: now + 5000,
        target: null,
        goal: "none",
        lastActivity: now,
      };
    if (n.treat !== null && n.eatKind === "none" && n.goal !== "treat")
      return goTo(n, now, clamp(n.treat, 0, e.max), "treat", "run");
    if (nd.hungry && nd.bowlFood && nd.bowlX !== null && n.goal !== "bowl")
      return goTo(n, now, clamp(nd.bowlX, 0, e.max), "bowl", "run");
    if (nd.veryHungry && nd.bowlX !== null && !nd.bowlFood && n.goal !== "wait") {
      const t = clamp(nd.bowlX, 0, e.max);
      return Math.abs(t - n.x) < 4
        ? { ...n, x: t, dir: 1, pose: "paw", goal: "wait", target: null, poseUntil: 0 }
        : goTo(n, now, t, "wait", "walk");
    }
    if (toy) {
      const r = play(n, e, toy);
      if (r) return r;
    } else if (nd.stuffed && nd.toy !== null && now >= n.lazyUntil && idlePose(n)) {
      return {
        ...n,
        pose: "paw",
        goal: "bat",
        poseUntil: now + 900,
        lazyUntil: now + LAZY_COOLDOWN_MS,
        target: null,
      };
    }
    if (
      nd.veryHungry &&
      nd.bowlX === null &&
      nd.pointerX !== null &&
      Math.abs(nd.pointerX - n.x) > 20
    ) {
      if (n.pose === "walk" && n.goal === "follow")
        n = { ...n, target: clamp(nd.pointerX, 0, e.max) };
      else return goTo(n, now, clamp(nd.pointerX, 0, e.max), "follow", "walk");
    }
  }
  if (
    n.box !== null &&
    n.boxLeaveAt === 0 &&
    n.goal !== "box" &&
    n.pose !== "box" &&
    (n.pose === "sit" || n.pose === "groom") &&
    n.fullStage === 0
  ) {
    return walkTo(n, now, n.box, "box");
  }
  if (n.purrUntil !== 0 && now >= n.purrUntil && n.kneadUntil <= now) n = { ...n, purrUntil: 0 };
  switch (n.pose) {
    case "sleep":
    case "carried":
    case "tired":
    case "lick":
    case "flop":
    case "blink":
      return n;
    case "jump":
      return now >= n.poseUntil ? { ...settle(n, now, 900), landUntil: now + 450 } : { ...n };
    case "paw":
      if (n.goal === "wait") {
        if (!(nd.veryHungry && nd.bowlX !== null && !nd.bowlFood)) return settle(n, now, 1500);
        return nd.pointerX === null ? n : { ...n, dir: nd.pointerX >= n.x ? 1 : -1 };
      }
      return now >= n.poseUntil ? settle(n, now, 600) : n;
    case "walk":
    case "run":
    case "pounce": {
      const f =
        n.pose === "pounce"
          ? POUNCE_SPEED_FACTOR
          : n.pose === "run"
            ? RUN_FACTOR
            : n.goal === "flee"
              ? FLEE_SPEED_FACTOR
              : 1;
      const px = e.speed * f * (e.dt / 1000);
      let target = n.target ?? (n.goal === "summon" ? e.max / 2 : n.x);
      if (n.goal === "bowl") {
        if (nd.bowlX === null) return settle(n, now, 1500);
        target = nd.bowlX;
      }
      const t = clamp(target, 0, e.max);
      const dist = t - n.x;
      if (Math.abs(dist) > px)
        return { ...n, x: clamp(n.x + Math.sign(dist) * px, 0, e.max), dir: dist > 0 ? 1 : -1 };
      const arrived = { ...n, x: t };
      if (n.goal === "bowl")
        return nd.bowlFood
          ? {
              ...arrived,
              dir: 1,
              pose: "eat",
              eatKind: "bowl",
              poseUntil: now + EAT_MS,
              target: null,
            }
          : settle(arrived, now, 1500);
      if (n.goal === "treat")
        return {
          ...arrived,
          dir: 1,
          pose: "eat",
          eatKind: "treat",
          poseUntil: now + TREAT_EAT_MS,
          target: null,
        };
      if (n.goal === "wait")
        return { ...arrived, dir: 1, pose: "paw", goal: "wait", target: null, poseUntil: 0 };
      if (n.goal === "chase" || n.goal === "follow")
        return { ...settle(arrived, now, 400), goal: "none" };
      if (n.goal === "box" && n.box !== null)
        return { ...arrived, pose: "box", poseUntil: now + BOX_STAY_MS, target: null };
      if (n.pose === "pounce") {
        const t0 = nd.toy;
        const caught =
          t0?.kind === "wand" &&
          t0.h < (e.speed / 0.9) * 0.6 &&
          Math.abs(t0.x - (t + (e.speed / 0.9) * (n.dir === 1 ? 0.78 : 0.22))) <
            (e.speed / 0.9) * 0.7 &&
          e.roll2 < 0.4;
        return {
          ...settle(arrived, now, 1500),
          pounceUntil: now + POUNCE_COOLDOWN_MS,
          catches: caught ? n.catches + 1 : n.catches,
        };
      }
      return settle(arrived, now, 1500 + e.roll * 3000);
    }
    case "eat":
      return n;
    case "box":
      if (now < n.poseUntil) return n;
      return n.boxLeaveAt === 0
        ? { ...n, boxLeaveAt: now + 1500, pose: "sit", poseUntil: now + 1500, goal: "none" }
        : n;
    case "crouch":
      if (n.goal === "stalk") return n;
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
      return {
        ...withTime(s, e.now),
        pose: "carried",
        target: null,
        goal: "none",
        poseUntil: 0,
        fullStage: 0,
        hold: "none",
        eatKind: "none",
      };
    case "fit":
      return s.x > e.max || s.x < 0 ? { ...s, x: clamp(s.x, 0, Math.max(0, e.max)) } : s;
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
            hold: "none",
            pose: "yawn",
            poseUntil: e.now + 2600,
            boxPending: s.box === null && e.roll < BOX_CHANCE,
          }
        : s;
    case "summon":
      return s.pose === "carried"
        ? s
        : { ...withTime(s, e.now), pose: "walk", poseUntil: 0, target: null, goal: "summon" };
    case "treat": {
      if (s.pose === "carried") return s;
      const awake = s.pose === "sleep" ? { ...s, pose: "sit" as const, hold: "none" as const } : s;
      if (!e.accept)
        return {
          ...withTime(awake, e.now),
          dir: awake.dir === 1 ? -1 : 1,
          pose: "sit",
          poseUntil: e.now + 1800,
          target: null,
          goal: "none",
        };
      return { ...withTime(awake, e.now), treat: e.x, eatKind: "none", fullStage: 0 };
    }
    case "party":
      return { ...withTime(s, e.now), partyUntil: e.now + PARTY_MS };
  }
}
