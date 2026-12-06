// What the pointer and the toys are doing, shared between the floor, the toy layer and the cat. Plain mutable fields
// (read once per frame) plus a tiny reactive part for what the screen shows (toy mode, yarn, tray, status card).
import { useEffect, useState } from "preact/hooks";
import { finishPlay } from "./pet";
import { updatePet } from "./pet-store";

export type ToyMode = "off" | "wand" | "laser";
export interface ToyUi {
  mode: ToyMode;
  yarn: boolean;
  tray: boolean;
  statusReq: number; // a new value shows the status card
}
export const IDLE_OFF_MS = 2 * 60 * 1000;
export const SESSION_MIN_MS = 5000;

export const toys = {
  px: 0, // pointer, client px
  py: 0,
  moved: 0, // time of the last pointer move while a toy was on
  tipX: 0, // the feather (wand) or the dot (laser), client px
  tipY: 0,
  h: 0, // height of the feather above the floor
  speed: 0,
  stillSince: 0,
  near: false,
  catX: 0, // the main cat, floor px
  catW: 0,
  playMs: 0, // active play time of the running session
  playKind: "wand" as "wand" | "laser" | "ball",
  ball: {
    x: 0, // left edge, floor px
    vx: 0,
    size: 0,
    max: 0,
    interest: 0,
    drag: false,
    apply: null as (() => void) | null,
  },
};

let ui: ToyUi = { mode: "off", yarn: false, tray: false, statusReq: 0 };
const subs = new Set<() => void>();
export const getUi = (): ToyUi => ui;
export function setUi(patch: Partial<ToyUi>): void {
  ui = { ...ui, ...patch };
  subs.forEach((f) => f());
}
export function useUi(): ToyUi {
  const [v, setV] = useState(getUi);
  useEffect(() => {
    const fn = () => setV(getUi());
    fn();
    subs.add(fn);
    return () => void subs.delete(fn);
  }, []);
  return v;
}

/** A play session ended: a session that lasted a few seconds earns affection (wand, yarn +5; laser +2). */
export function endSession(kind: "wand" | "laser" | "ball"): void {
  const ms = toys.playMs;
  toys.playMs = 0;
  if (ms >= SESSION_MIN_MS) updatePet((p) => finishPlay(p, kind === "laser" ? 2 : 5));
}

export function setToyMode(mode: ToyMode): void {
  const cur = ui.mode;
  if (cur === mode) return;
  if (cur !== "off") endSession(cur);
  toys.moved = Date.now();
  setUi({ mode });
}
export function toggleToy(mode: "wand" | "laser"): void {
  setToyMode(ui.mode === mode ? "off" : mode);
}

export function setYarn(on: boolean): void {
  if (on === ui.yarn) return;
  if (on) {
    toys.ball.vx = 0;
    toys.ball.interest = 8;
    toys.ball.x = -1; // placed by the ball itself once the floor width is known
  } else endSession("ball");
  setUi({ yarn: on });
}
export const toggleYarn = (): void => setYarn(!ui.yarn);
export const showStatus = (): void => setUi({ statusReq: ui.statusReq + 1 });
