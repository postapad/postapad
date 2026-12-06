// Pure state machine for the cat companion. No DOM, no timers, no storage: callers pass the clock in.
// Its only input is "the user is active" (a timestamp); it never sees what was typed.

export type CatPose = "sitting" | "sleeping" | "watching";

export interface CatState {
  pose: CatPose;
  lastActivity: number;
  lastKey: number;
  purrUntil: number; // 0 = not purring
  bubble: number | null; // index into the line list, or null
  bubbleUntil: number;
}

export type CatEvent =
  | { type: "activity"; now: number; typing: boolean }
  | { type: "tick"; now: number }
  | { type: "pet"; now: number; roll: number; pick: number };

export const SLEEP_AFTER_MS = 3 * 60 * 1000;
export const WATCH_MS = 2500; // stays "watching" this long after the last key
export const PURR_MS = 2200;
export const BUBBLE_MS = 4000;
export const BUBBLE_CHANCE = 0.4;
export const LINE_COUNT = 8;

export function initialCat(now: number): CatState {
  return {
    pose: "sitting",
    lastActivity: now,
    lastKey: 0,
    purrUntil: 0,
    bubble: null,
    bubbleUntil: 0,
  };
}

export function catReducer(s: CatState, e: CatEvent): CatState {
  switch (e.type) {
    case "activity": {
      const lastKey = e.typing ? e.now : s.lastKey;
      const pose: CatPose = e.typing ? "watching" : s.pose === "sleeping" ? "sitting" : s.pose;
      if (pose === s.pose && lastKey === s.lastKey && e.now === s.lastActivity) return s;
      return { ...s, pose, lastActivity: e.now, lastKey };
    }
    case "tick": {
      let next = s;
      if (s.pose === "watching" && e.now - s.lastKey >= WATCH_MS)
        next = { ...next, pose: "sitting" };
      if (next.pose === "sitting" && e.now - s.lastActivity >= SLEEP_AFTER_MS)
        next = { ...next, pose: "sleeping" };
      if (s.purrUntil !== 0 && e.now >= s.purrUntil) next = { ...next, purrUntil: 0 };
      if (s.bubble !== null && e.now >= s.bubbleUntil)
        next = { ...next, bubble: null, bubbleUntil: 0 };
      return next;
    }
    case "pet": {
      const talk = e.roll < BUBBLE_CHANCE;
      const pick = Math.min(LINE_COUNT - 1, Math.max(0, Math.floor(e.pick)));
      return {
        ...s,
        pose: s.pose === "sleeping" ? "sitting" : s.pose,
        lastActivity: e.now,
        purrUntil: e.now + PURR_MS,
        bubble: talk ? pick : null,
        bubbleUntil: talk ? e.now + BUBBLE_MS : 0,
      };
    }
  }
}
