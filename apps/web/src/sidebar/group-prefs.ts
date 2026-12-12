// The user's choices for the group tree (sort inside groups, pinned groups, low-attention notes, manual order), read
// from and written to the profile settings. The note files are never touched.
import {
  GROUP_PIN,
  clampGroupPin,
  normalizeGroupNoteSort,
  normalizeGroupOrder,
  normalizeGroupPins,
  normalizeNoteIdList,
  normalizeNoteRowMode,
  type GroupNoteSort,
  type GroupPath,
  type NoteRowMode,
  type Settings,
} from "@postapad/core";
import { useEffect, useState } from "preact/hooks";
import { getSettings, setSettings, subscribeSettings } from "../settings";
import { renameExpanded } from "./groups";
import type { TreePrefs } from "./groups";

/** The settings fields the tree owns. */
export interface PrefsPatch {
  groupNoteSort?: GroupNoteSort;
  groupPins?: Record<string, number>;
  groupLowNotes?: string[];
  groupNoteOrder?: Record<string, string[]>;
  noteRowMode?: NoteRowMode;
}

export { GROUP_PIN, clampGroupPin };

export function prefsFromSettings(s: Settings): TreePrefs {
  return {
    sort: s.groupNoteSort,
    pins: s.groupPins,
    low: new Set(s.groupLowNotes),
    order: s.groupNoteOrder,
    overviewFirst: s.groupOverviewFirst,
  };
}

/** A patch from outside this window (a message): only well-formed fields survive. */
export function cleanPatch(raw: unknown): PrefsPatch {
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const out: PrefsPatch = {};
  if ("groupNoteSort" in r) out.groupNoteSort = normalizeGroupNoteSort(r.groupNoteSort);
  if ("groupPins" in r) out.groupPins = normalizeGroupPins(r.groupPins);
  if ("groupLowNotes" in r) out.groupLowNotes = normalizeNoteIdList(r.groupLowNotes);
  if ("groupNoteOrder" in r) out.groupNoteOrder = normalizeGroupOrder(r.groupNoteOrder);
  if ("noteRowMode" in r) out.noteRowMode = normalizeNoteRowMode(r.noteRowMode);
  return out;
}

export function applyPrefsPatch(patch: PrefsPatch): void {
  setSettings(cleanPatch(patch) as Partial<Record<string, unknown>>);
}

/** Re-reads the settings when they change. */
export function useSetting<T>(pick: (s: Settings) => T): T {
  const [, bump] = useState(0);
  useEffect(() => subscribeSettings(() => bump((n) => n + 1)), []);
  return pick(getSettings());
}

let cached: { s: Settings; prefs: TreePrefs } | null = null;
/** The tree prefs of the current settings (the same object until a setting changes). */
export function currentTreePrefs(): TreePrefs {
  const s = getSettings();
  if (cached?.s !== s) cached = { s, prefs: prefsFromSettings(s) };
  return cached.prefs;
}

export function useTreePrefs(): TreePrefs {
  const [, bump] = useState(0);
  useEffect(() => subscribeSettings(() => bump((n) => n + 1)), []);
  return currentTreePrefs();
}

/** A note is (un)marked as low attention. */
export function withLow(low: ReadonlySet<string>, id: string, on: boolean): string[] {
  const next = new Set(low);
  if (on) next.add(id.toUpperCase());
  else next.delete(id.toUpperCase());
  return [...next];
}

/** Per-group records (pins, manual order) follow a group that was renamed or moved, with every group below it. */
export function renameKeys<T>(
  rec: Readonly<Record<string, T>>,
  from: GroupPath,
  to: GroupPath,
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const p of Object.keys(rec)) {
    const [moved] = [...renameExpanded(new Set([p]), from, to)];
    if (moved !== undefined) out[moved] = rec[p]!;
  }
  return out;
}

/** Puts `id` before `before` (or last) in the list of the notes of one group, `shown` being the order on screen. */
export function reorderIds(shown: readonly string[], id: string, before: string | null): string[] {
  const me = id.toUpperCase();
  const rest = shown.map((x) => x.toUpperCase()).filter((x) => x !== me);
  const at = before === null ? -1 : rest.indexOf(before.toUpperCase());
  rest.splice(at < 0 ? rest.length : at, 0, me);
  return rest;
}
