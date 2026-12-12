// The note window: the app's own page with `?view=note&note=<id>`, opened by "Open in new window". DOM-free so it can
// be unit-tested. Only the note id (and two flags) travel in the address; the window reads the note from storage itself.
// Also the pure parts of remembering window positions and of gathering windows next to the main window.

import { isDefaultProfile, activeProfileId, names } from "../profiles/active";
import { parseAiPanelMessage, type AiPanelMessage } from "../ai/panel/detach-protocol";
import { parseGroupsMessage, type GroupsMessage } from "../sidebar/groups-protocol";
import { WINDOWABLE_PANES, type PaneId } from "@postapad/core";

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i;

/** localStorage key prefix of one remembered window of the active profile (followed by the note id). */
export const WINDOW_KEY_PREFIX = names().windowKeyPrefix;
/** Web Lock prefix of the window that edits a note (followed by the note id); per profile. */
export const NOTE_LOCK_PREFIX = names().noteLockPrefix;
/** BroadcastChannel shared by the main window and the note windows. */
export const WINDOWS_CHANNEL = names().windowsChannel;

export interface NoteWindowTarget {
  readonly noteId: string;
  /** Wait for another window that still edits this note instead of reporting it (a hand-over). */
  readonly handOver: boolean;
  /** The window lives inside a Picture-in-Picture frame (always on top). */
  readonly pip: boolean;
}

export const isNoteId = (s: string): boolean => ULID.test(s);

/** Whether the address asks for a note window (even with a bad note id, which the window then reports). */
export const isNoteWindowSearch = (search: string): boolean =>
  new URLSearchParams(search).get("view") === "note";

/** The target of a note window address, or null when it is not one or the note id is not valid. */
export function parseNoteWindowSearch(search: string): NoteWindowTarget | null {
  const p = new URLSearchParams(search);
  if (p.get("view") !== "note") return null;
  const noteId = p.get("note");
  if (noteId === null || !ULID.test(noteId)) return null;
  return {
    noteId: noteId.toUpperCase(),
    handOver: p.get("handover") === "1",
    pip: p.get("pip") === "1",
  };
}

/** The address of a note window, relative to the app's base address `base`. */
export function noteWindowUrl(
  base: string,
  target: Partial<NoteWindowTarget> & { noteId: string },
): string {
  const u = new URL(base);
  u.search = "";
  u.hash = "";
  u.searchParams.set("view", "note");
  u.searchParams.set("note", target.noteId.toUpperCase());
  if (target.handOver) u.searchParams.set("handover", "1");
  if (target.pip) u.searchParams.set("pip", "1");
  if (!isDefaultProfile()) u.searchParams.set("profile", activeProfileId());
  return u.toString();
}

/** Whether the address asks for a pane window (`?view=pane&pane=<id>`). */
export const isPaneWindowSearch = (search: string): boolean =>
  new URLSearchParams(search).get("view") === "pane";

/** The pane of a pane window address, or null when it is not one or the pane cannot have a window. */
export function parsePaneWindowSearch(search: string): PaneId | null {
  const p = new URLSearchParams(search);
  const pane = p.get("view") === "pane" ? p.get("pane") : null;
  return WINDOWABLE_PANES.find((id) => id === pane) ?? null;
}

/** The whole sidebar (note list and groups) in a window of its own uses the note list's pane id in its address. */
export const SIDEBAR_PANE = "notes" satisfies PaneId;

/** Whether the address asks for the sidebar's own window (`?view=pane&pane=notes`). */
export function isSidebarWindowSearch(search: string): boolean {
  const p = new URLSearchParams(search);
  return p.get("view") === "pane" && p.get("pane") === SIDEBAR_PANE;
}

/** The address of a pane window, relative to the app's base address `base`. */
export function paneWindowUrl(base: string, pane: PaneId): string {
  const u = new URL(base);
  u.search = "";
  u.hash = "";
  u.searchParams.set("view", "pane");
  u.searchParams.set("pane", pane);
  if (!isDefaultProfile()) u.searchParams.set("profile", activeProfileId());
  return u.toString();
}

/** The window name of a note: opening the same name again addresses the same window. */
export const noteWindowName = (noteId: string): string => names().noteWindowName(noteId);
export const noteLockName = (noteId: string): string =>
  `${NOTE_LOCK_PREFIX}${noteId.toUpperCase()}`;
export const windowKey = (noteId: string): string => `${WINDOW_KEY_PREFIX}${noteId.toUpperCase()}`;

/** The note id of a lock name made by `noteLockName`, or null. */
export function noteIdOfLock(name: string): string | null {
  if (!name.startsWith(NOTE_LOCK_PREFIX)) return null;
  const id = name.slice(NOTE_LOCK_PREFIX.length);
  return ULID.test(id) ? id.toUpperCase() : null;
}

// ---- remembered windows ----

export interface WindowBounds {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}
export interface SavedWindow extends WindowBounds {
  readonly noteId: string;
}

export const MIN_WINDOW = { w: 320, h: 240 } as const;
export const DEFAULT_WINDOW = { w: 520, h: 680 } as const;

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** A remembered window from its stored JSON, or null when anything in it is not valid. */
export function parseSavedWindow(noteId: string, raw: string | null): SavedWindow | null {
  if (raw === null || !isNoteId(noteId)) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (!finite(o.x) || !finite(o.y) || !finite(o.w) || !finite(o.h)) return null;
  return {
    noteId: noteId.toUpperCase(),
    x: Math.round(o.x),
    y: Math.round(o.y),
    w: Math.max(MIN_WINDOW.w, Math.round(o.w)),
    h: Math.max(MIN_WINDOW.h, Math.round(o.h)),
  };
}

/** Remembered bounds of a pane window from its stored JSON, or null when anything in it is not valid. */
export function parseSavedBounds(
  raw: string | null,
  min: { w: number; h: number },
): WindowBounds | null {
  if (raw === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (!finite(o.x) || !finite(o.y) || !finite(o.w) || !finite(o.h)) return null;
  return {
    x: Math.round(o.x),
    y: Math.round(o.y),
    w: Math.max(min.w, Math.round(o.w)),
    h: Math.max(min.h, Math.round(o.h)),
  };
}

export const serializeSavedWindow = (b: WindowBounds): string =>
  JSON.stringify({
    x: Math.round(b.x),
    y: Math.round(b.y),
    w: Math.round(b.w),
    h: Math.round(b.h),
  });

/** Keeps `b` on the screen area `area` (a window restored on a monitor that is gone returns to the visible area). */
export function fitToArea(b: WindowBounds, area: WindowBounds): WindowBounds {
  const w = Math.min(Math.max(MIN_WINDOW.w, b.w), area.w);
  const h = Math.min(Math.max(MIN_WINDOW.h, b.h), area.h);
  const x = Math.min(Math.max(b.x, area.x), area.x + area.w - w);
  const y = Math.min(Math.max(b.y, area.y), area.y + area.h - h);
  return { x, y, w, h };
}

/**
 * Where each of the windows with the given sizes goes so that all sit next to the main window: right of it when
 * they fit on the screen area, otherwise left of it, otherwise cascaded over its right half. Windows are stacked
 * in a column and start a new column when the column is full.
 */
export function gatherLayout(
  main: WindowBounds,
  area: WindowBounds,
  sizes: readonly { w: number; h: number }[],
): WindowBounds[] {
  const out: WindowBounds[] = [];
  const widest = sizes.reduce((m, s) => Math.max(m, s.w), 0);
  const rightRoom = area.x + area.w - (main.x + main.w);
  const leftRoom = main.x - area.x;
  const side: "right" | "left" | "over" =
    rightRoom >= widest ? "right" : leftRoom >= widest ? "left" : "over";
  let colX =
    side === "right" ? main.x + main.w : side === "left" ? main.x - widest : main.x + main.w / 2;
  let y = side === "over" ? main.y : area.y;
  let colW = 0;
  const STEP = 32;
  sizes.forEach((s, i) => {
    if (side === "over") {
      out.push(fitToArea({ x: colX + i * STEP, y: y + i * STEP, w: s.w, h: s.h }, area));
      return;
    }
    if (y + s.h > area.y + area.h && y > area.y) {
      // Column full: the next column goes further out on the same side.
      colX = side === "right" ? colX + colW : colX - colW;
      y = area.y;
      colW = 0;
    }
    out.push(
      fitToArea({ x: side === "left" ? colX + widest - s.w : colX, y, w: s.w, h: s.h }, area),
    );
    y += s.h;
    colW = Math.max(colW, s.w);
  });
  return out;
}

// ---- messages on the windows channel ----

export type ReleaseStatus = "busy" | "released" | "failed";
/** The answer to "has the note's editor typed anything": "idle" (nothing typed, nothing being written) or "busy". */
export type IdleStatus = "idle" | "busy";

export type WindowsMessage =
  /** A note window holds its note and asks the main window to write what it still holds for it. */
  | { type: "open"; noteId: string; from: string }
  /** The main window wrote everything it held for the note. */
  | { type: "flushed"; noteId: string; to: string }
  /** A window asks the window that edits a note to hand the note over (see edit-lock.ts). */
  | { type: "release"; noteId: string; from: string }
  /** The window that asked for a note no longer takes it (it gave up, or closed): the holder edits on. */
  | { type: "release-cancel"; noteId: string; from: string }
  /** The window that took a note over says so (the former holder then waits for the end of that window's turn). */
  | { type: "taken"; noteId: string; from: string }
  /** The holder's answer: it is still saving ("busy"), gave the note up ("released") or could not ("failed"). */
  | { type: "release-reply"; noteId: string; to: string; status: ReleaseStatus }
  /** A window that wants to write into a note another window edits asks that window whether it typed nothing yet. */
  | { type: "idle-ask"; noteId: string; from: string }
  /** The editing window's answer to "idle-ask". */
  | { type: "idle-reply"; noteId: string; to: string; status: IdleStatus }
  /** Every note window moves next to the main window, to the given bounds. */
  | { type: "gather"; slots: Readonly<Record<string, WindowBounds>> }
  /** Every other window of this profile brings itself to the front (Gather windows). */
  | { type: "raise" }
  /** Bring the window of a note to the front. */
  | { type: "focus"; noteId: string }
  /** A note window asks the main window to show a note (a link clicked inside it). */
  | { type: "show"; noteId: string }
  /** The main window asks every note window of this profile to save everything it holds (before an app reload). */
  | { type: "save-all"; token: string }
  /** A note window's answer to "save-all": `ok` is false when a save failed. */
  | { type: "save-all-reply"; token: string; noteId: string; ok: boolean }
  /** The main window asks every note window of this profile to save and close (a profile switch). */
  | { type: "close" }
  /** Between the main window and the AI panel's own window (ai/panel/detach-protocol.ts). */
  | { type: "ai-panel"; msg: AiPanelMessage }
  /** Between the main window and the own window of a pane (sidebar/groups-protocol.ts). */
  | { type: "pane"; pane: "groups"; msg: GroupsMessage }
  /** Between the main window and the sidebar's own window (windows/sidebar-host.tsx, windows/sidebar-window.tsx). */
  | { type: "sidebar"; msg: SidebarMessage };

/**
 * The sidebar's window says "hello" once it holds its lock. The main window says "main-here" when it follows the
 * window (also after a reload), "selected" with the note it shows, "main-gone" before it goes away, and asks the window
 * to "focus" or "close". A note picked in the window travels as the common "show" message.
 */
export type SidebarMessage =
  | { kind: "hello" }
  | { kind: "main-here" }
  | { kind: "main-gone" }
  | { kind: "focus" }
  | { kind: "close" }
  | { kind: "selected"; noteId: string | null };

export function parseWindowsMessage(v: unknown): WindowsMessage | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  const id = (k: string): string | null =>
    typeof o[k] === "string" && ULID.test(o[k]) ? o[k].toUpperCase() : null;
  switch (o.type) {
    case "open": {
      const noteId = id("noteId");
      return noteId !== null && typeof o.from === "string"
        ? { type: "open", noteId, from: o.from }
        : null;
    }
    case "flushed": {
      const noteId = id("noteId");
      return noteId !== null && typeof o.to === "string"
        ? { type: "flushed", noteId, to: o.to }
        : null;
    }
    case "release": {
      const noteId = id("noteId");
      return noteId !== null && typeof o.from === "string"
        ? { type: "release", noteId, from: o.from }
        : null;
    }
    case "idle-ask": {
      const noteId = id("noteId");
      return noteId !== null && typeof o.from === "string"
        ? { type: "idle-ask", noteId, from: o.from }
        : null;
    }
    case "idle-reply": {
      const noteId = id("noteId");
      const st = o.status;
      return noteId !== null && typeof o.to === "string" && (st === "idle" || st === "busy")
        ? { type: "idle-reply", noteId, to: o.to, status: st }
        : null;
    }
    case "taken":
    case "release-cancel": {
      const noteId = id("noteId");
      return noteId !== null && typeof o.from === "string"
        ? { type: o.type, noteId, from: o.from }
        : null;
    }
    case "release-reply": {
      const noteId = id("noteId");
      const st = o.status;
      return noteId !== null &&
        typeof o.to === "string" &&
        (st === "busy" || st === "released" || st === "failed")
        ? { type: "release-reply", noteId, to: o.to, status: st }
        : null;
    }
    case "focus":
    case "show": {
      const noteId = id("noteId");
      return noteId !== null ? { type: o.type, noteId } : null;
    }
    case "save-all":
      return typeof o.token === "string" ? { type: "save-all", token: o.token } : null;
    case "save-all-reply": {
      const noteId = id("noteId");
      return noteId !== null && typeof o.token === "string" && typeof o.ok === "boolean"
        ? { type: "save-all-reply", token: o.token, noteId, ok: o.ok }
        : null;
    }
    case "close":
      return { type: "close" };
    case "raise":
      return { type: "raise" };
    case "ai-panel": {
      const msg = parseAiPanelMessage(o.msg);
      return msg ? { type: "ai-panel", msg } : null;
    }
    case "sidebar": {
      const m = o.msg as Record<string, unknown> | null;
      if (typeof m !== "object" || m === null) return null;
      switch (m.kind) {
        case "hello":
        case "main-here":
        case "main-gone":
        case "focus":
        case "close":
          return { type: "sidebar", msg: { kind: m.kind } };
        case "selected": {
          if (m.noteId === null)
            return { type: "sidebar", msg: { kind: "selected", noteId: null } };
          return typeof m.noteId === "string" && ULID.test(m.noteId)
            ? { type: "sidebar", msg: { kind: "selected", noteId: m.noteId.toUpperCase() } }
            : null;
        }
        default:
          return null;
      }
    }
    case "pane": {
      if (o.pane !== "groups") return null;
      const msg = parseGroupsMessage(o.msg);
      return msg ? { type: "pane", pane: "groups", msg } : null;
    }
    case "gather": {
      if (typeof o.slots !== "object" || o.slots === null) return null;
      const slots: Record<string, WindowBounds> = {};
      for (const [k, b] of Object.entries(o.slots)) {
        const r = b as Record<string, unknown> | null;
        if (!ULID.test(k) || !r || !finite(r.x) || !finite(r.y) || !finite(r.w) || !finite(r.h))
          return null;
        slots[k.toUpperCase()] = { x: r.x, y: r.y, w: r.w, h: r.h };
      }
      return { type: "gather", slots };
    }
    default:
      return null;
  }
}
