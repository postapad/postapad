// The group view in a window of its own: the messages it trades with the main window over the windows channel. Pure
// (unit-tested). The main window owns the notes and every write (one owner); the window shows a snapshot of the tree
// and sends the user's clicks back as intents. Anything that is not valid is dropped on arrival.
import {
  GROUP_NOTE_SORTS,
  STORAGE_ERROR_CODES,
  normalizeGroupOrder,
  normalizeGroupPins,
  normalizeNoteIdList,
  type GroupNoteSort,
  type StorageErrorCode,
} from "@postapad/core";

export const GROUPS_PANE = "groups";
export const GROUPS_WINDOW_SIZE = { w: 320, h: 600 } as const;

/** What the tree shows: the groups with counts, the notes by group and the number of notes in no group. */
export interface GroupsSnapshot {
  /** Increases by one per snapshot of one main window. */
  rev: number;
  rows: { path: string; name: string; depth: number; count: number }[];
  groups: string[];
  notes: [string, { id: string; title: string; created?: number; modified?: number }[]][];
  /** How the tree is ordered and folded (the main window's settings). */
  prefs: {
    sort: GroupNoteSort;
    pins: Record<string, number>;
    low: string[];
    order: Record<string, string[]>;
  };
  loose: number;
  filter: string | null;
  selectedId: string | null;
  writable: boolean;
  /** The groups the sidebar tree has open; the window shows the same ones. */
  expanded: string[];
  /** The groups that have an overview page (the group menu says "Open" instead of "Create"). */
  overviews: string[];
}

/** A change the window asks the main window to make. */
export type GroupsOp =
  | { op: "create"; path: string }
  | { op: "rename"; from: string; to: string }
  | { op: "trash"; path: string }
  | { op: "move-note"; noteId: string; dest: string }
  | { op: "new-note"; group: string }
  /** Opens the group's overview page in the main window, creating it first when the group has none. */
  | { op: "overview"; path: string }
  /** Only the fields present are changed; the main window normalizes them before it stores them. */
  | { op: "prefs"; patch: Record<string, unknown> };

export type GroupsMessage =
  /** Window → main: it is open (holds its lock) and wants a snapshot. */
  | { kind: "hello" }
  /** Window → main: show this note in the main window's editor. */
  | { kind: "show"; noteId: string }
  /** Window → main: filter the main note list by this group (null: no filter; "": notes in no group). */
  | { kind: "filter"; path: string | null }
  /** Window → main: the groups that are open now (the main window keeps them, remembers them and sends them back). */
  | { kind: "expand"; paths: string[] }
  /** Window → main: a change, numbered so its answer can be matched. */
  | { kind: "do"; id: number; change: GroupsOp }
  /** Main → window. */
  | ({ kind: "snapshot" } & GroupsSnapshot)
  /** Main → window: the answer to the change numbered `id`. */
  | { kind: "done"; id: number; ok: true }
  | { kind: "done"; id: number; ok: false; refused: boolean; code: StorageErrorCode | null }
  /** Main → window: the main window is going away (reload or close); wait for it. */
  | { kind: "main-gone" }
  /** Main → window: close (the tree moved back). */
  | { kind: "close" }
  /** Main → window: come to the front. */
  | { kind: "focus" };

const MAX_PATH = 1024;
const MAX_ROWS = 200_000;
const MAX_PATCH = 2_000_000;

const isStr = (v: unknown): v is string => typeof v === "string";
const isPath = (v: unknown): v is string => isStr(v) && v.length <= MAX_PATH;
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
const isNullablePath = (v: unknown): v is string | null => v === null || isPath(v);

function parseOp(v: unknown): GroupsOp | null {
  if (!isObj(v)) return null;
  switch (v.op) {
    case "create":
    case "trash":
    case "overview":
      return isPath(v.path) ? { op: v.op, path: v.path } : null;
    case "rename":
      return isPath(v.from) && isPath(v.to) ? { op: "rename", from: v.from, to: v.to } : null;
    case "move-note":
      return isStr(v.noteId) && v.noteId.length <= 64 && isPath(v.dest)
        ? { op: "move-note", noteId: v.noteId, dest: v.dest }
        : null;
    case "new-note":
      return isPath(v.group) ? { op: "new-note", group: v.group } : null;
    case "prefs":
      return isObj(v.patch) && JSON.stringify(v.patch).length <= MAX_PATCH
        ? { op: "prefs", patch: v.patch }
        : null;
    default:
      return null;
  }
}

function parseSnapshot(v: Record<string, unknown>): GroupsMessage | null {
  if (!isInt(v.rev) || !isInt(v.loose) || typeof v.writable !== "boolean") return null;
  if (!isNullablePath(v.filter) || !(v.selectedId === null || isStr(v.selectedId))) return null;
  if (!Array.isArray(v.rows) || v.rows.length > MAX_ROWS) return null;
  if (!Array.isArray(v.groups) || !v.groups.every(isPath)) return null;
  if (!Array.isArray(v.notes)) return null;
  if (!Array.isArray(v.expanded) || !v.expanded.every(isPath)) return null;
  if (!Array.isArray(v.overviews) || !v.overviews.every(isPath)) return null;
  if (!isObj(v.prefs) || !(GROUP_NOTE_SORTS as readonly unknown[]).includes(v.prefs.sort))
    return null;
  const prefs: GroupsSnapshot["prefs"] = {
    sort: v.prefs.sort as GroupNoteSort,
    pins: normalizeGroupPins(v.prefs.pins),
    low: normalizeNoteIdList(v.prefs.low),
    order: normalizeGroupOrder(v.prefs.order),
  };
  const rows: GroupsSnapshot["rows"] = [];
  for (const r of v.rows) {
    if (!isObj(r) || !isPath(r.path) || !isStr(r.name) || !isInt(r.depth) || !isInt(r.count))
      return null;
    rows.push({ path: r.path, name: r.name, depth: r.depth, count: r.count });
  }
  const notes: GroupsSnapshot["notes"] = [];
  for (const e of v.notes) {
    if (!Array.isArray(e) || e.length !== 2 || !isPath(e[0]) || !Array.isArray(e[1])) return null;
    const list: { id: string; title: string; created?: number; modified?: number }[] = [];
    for (const n of e[1] as unknown[]) {
      if (!isObj(n) || !isStr(n.id) || !isStr(n.title)) return null;
      list.push({
        id: n.id,
        title: n.title,
        ...(typeof n.created === "number" && Number.isFinite(n.created)
          ? { created: n.created }
          : {}),
        ...(typeof n.modified === "number" && Number.isFinite(n.modified)
          ? { modified: n.modified }
          : {}),
      });
    }
    notes.push([e[0], list]);
  }
  return {
    kind: "snapshot",
    rev: v.rev,
    rows,
    groups: v.groups,
    notes,
    loose: v.loose,
    filter: v.filter,
    selectedId: v.selectedId,
    writable: v.writable,
    expanded: v.expanded,
    overviews: v.overviews,
    prefs,
  };
}

/** A message of the group window protocol, or null when anything in it is not valid. */
export function parseGroupsMessage(v: unknown): GroupsMessage | null {
  if (!isObj(v)) return null;
  switch (v.kind) {
    case "hello":
    case "main-gone":
    case "close":
    case "focus":
      return { kind: v.kind };
    case "show":
      return isStr(v.noteId) && v.noteId.length <= 64 ? { kind: "show", noteId: v.noteId } : null;
    case "expand":
      return Array.isArray(v.paths) && v.paths.length <= MAX_ROWS && v.paths.every(isPath)
        ? { kind: "expand", paths: v.paths }
        : null;
    case "filter":
      return isNullablePath(v.path) ? { kind: "filter", path: v.path } : null;
    case "do": {
      const change = parseOp(v.change);
      return change && isInt(v.id) ? { kind: "do", id: v.id, change } : null;
    }
    case "done": {
      if (!isInt(v.id)) return null;
      if (v.ok === true) return { kind: "done", id: v.id, ok: true };
      if (v.ok !== false || typeof v.refused !== "boolean") return null;
      const code =
        v.code === null
          ? null
          : (STORAGE_ERROR_CODES as readonly unknown[]).includes(v.code)
            ? (v.code as StorageErrorCode)
            : undefined;
      return code === undefined
        ? null
        : { kind: "done", id: v.id, ok: false, refused: v.refused, code };
    }
    case "snapshot":
      return parseSnapshot(v);
    default:
      return null;
  }
}

/** The window's copy of the tree: a snapshot older than the one it has is ignored (`rev` only grows per main window). */
export function takeSnapshot(
  current: GroupsSnapshot | null,
  next: GroupsSnapshot,
): GroupsSnapshot | null {
  if (current && next.rev <= current.rev && next.rev !== 1) return null;
  return next;
}
