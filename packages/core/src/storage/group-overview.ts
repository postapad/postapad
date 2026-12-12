// A group's overview page: the note marked `overview: true` (FORMAT.md 3.3, 5.2) that sits directly in the
// group's folder. Pure functions over what the note list already knows; nothing is read or rewritten.
import { isInGroup } from "./groups";
import { groupKey } from "./validate";
import type { GroupPath } from "../format/types";

/** What the resolver needs of a note. */
export interface OverviewCandidate {
  readonly id: string;
  readonly group: GroupPath;
  /** `overview: true` in the note's frontmatter. */
  readonly overview: boolean;
}

export interface GroupOverview {
  /** The note used as the group's overview: the lowest id of the notes marked in that folder. */
  readonly id: string;
  /** The other notes marked in the same folder (they are shown a notice and left as they are). */
  readonly also: readonly string[];
}

const byId = (a: string, b: string): number => {
  const x = a.toUpperCase();
  const y = b.toUpperCase();
  return x < y ? -1 : x > y ? 1 : 0;
};

/**
 * The overview of every group that has one, by `groupKey` of the group. A note marked in the vault root has no
 * group and is ignored. Two marked notes in one folder: the lowest id wins.
 */
export function groupOverviews(notes: Iterable<OverviewCandidate>): Map<string, GroupOverview> {
  const found = new Map<string, string[]>();
  for (const n of notes) {
    if (!n.overview || n.group === "") continue;
    const k = groupKey(n.group);
    const list = found.get(k);
    if (list) list.push(n.id);
    else found.set(k, [n.id]);
  }
  const out = new Map<string, GroupOverview>();
  for (const [k, ids] of found) {
    ids.sort(byId);
    out.set(k, { id: ids[0]!, also: ids.slice(1) });
  }
  return out;
}

/** The overview of `group`, or `null` (none, or `group` is the root). */
export function overviewOfGroup(
  notes: Iterable<OverviewCandidate>,
  group: GroupPath,
): GroupOverview | null {
  if (group === "") return null;
  return groupOverviews(notes).get(groupKey(group)) ?? null;
}

/**
 * The notes an overview lists: those in its group (and, with `subgroups`, inside it), the overview itself left
 * out. Order is kept.
 */
export function notesInGroup<T extends { readonly id: string; readonly group: GroupPath }>(
  notes: Iterable<T>,
  group: GroupPath,
  overviewId: string,
  subgroups: boolean,
): T[] {
  const key = groupKey(group);
  const out: T[] = [];
  for (const n of notes) {
    if (n.id.toUpperCase() === overviewId.toUpperCase()) continue;
    if (subgroups ? isInGroup(n.group, group) : groupKey(n.group) === key) out.push(n);
  }
  return out;
}
