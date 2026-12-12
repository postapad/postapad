// Group overview pages (FORMAT.md 3.3, 5.2): which note, if any, is the overview of a group, and the actions that
// open, create or (un)mark one. The note list already carries the flag; nothing is read from disk here.
import {
  groupLeaf,
  groupOverviews,
  overviewOfGroup,
  type GroupOverview,
  type GroupPath,
} from "@postapad/core";
import { allEntries, createNote, getEntry } from "./store";

function candidates() {
  return allEntries().filter((e) => e.trashedAt === null);
}

/** The overview of `group` (the lowest id when several notes of the folder are marked), or `null`. */
export function overviewForGroup(group: GroupPath): GroupOverview | null {
  return overviewOfGroup(candidates(), group);
}

/** When the open note is a group's overview: that group and what else is marked in the folder. */
export function overviewInfo(
  noteId: string | null,
): { group: GroupPath; used: boolean; usedId: string } | null {
  if (noteId === null) return null;
  const e = getEntry(noteId);
  if (!e || !e.overview || e.trashedAt !== null || e.group === "") return null;
  const o = overviewOfGroup(candidates(), e.group);
  if (!o) return null;
  return { group: e.group, used: o.id.toUpperCase() === e.id.toUpperCase(), usedId: o.id };
}

/** Every group that has an overview, by `groupKey` (for the group menus). */
export function allOverviews(): Map<string, GroupOverview> {
  return groupOverviews(candidates());
}

/** Creates the group's overview page (title: the group's name) and returns its id. */
export function createOverview(group: GroupPath): Promise<string> {
  return createNote("", { group, title: groupLeaf(group), overview: true });
}
