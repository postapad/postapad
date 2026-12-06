// Window state: pure sanitizer plus a small atomic JSON store.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface MainWindowState extends Rect {
  maximized: boolean;
}

export const MIN_WIDTH = 480;
export const MIN_HEIGHT = 360;
export const DEFAULT_SIZE = { width: 1280, height: 800 };
const LIMIT = 32768;

const isCoord = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= -LIMIT && v <= LIMIT;

function intersects(a: Rect, b: Rect): boolean {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w >= 100 && h >= 100;
}

/** Returns a usable state, or null (caller centres on the primary display with default size). */
export function sanitizeWindowState(
  raw: unknown,
  workAreas: readonly Rect[],
): MainWindowState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const { x, y, width, height, maximized } = o;
  if (!isCoord(x) || !isCoord(y) || !isCoord(width) || !isCoord(height)) return null;
  if (width < MIN_WIDTH || height < MIN_HEIGHT) return null;
  const rect = { x, y, width, height };
  if (!workAreas.some((a) => intersects(rect, a))) return null;
  return { ...rect, maximized: maximized === true };
}

/** Note windows keep only a size. */
export function sanitizeSize(raw: unknown): { width: number; height: number } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { width, height } = raw as Record<string, unknown>;
  if (!isCoord(width) || !isCoord(height) || width < MIN_WIDTH || height < MIN_HEIGHT) return null;
  return { width, height };
}

export function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null; // missing or corrupt: ignored and replaced on the next save
  }
}

export function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, file);
}
