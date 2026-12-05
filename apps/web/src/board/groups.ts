// Pure, DOM-free groups of sticky cards. A group is a set of at least two cards that move together; a card is in
// at most one group. Groups are per device (kept next to the places), never stored in a note.

export type Groups = Record<string, string[]>;

/** The group a card is in, if any. */
export function groupOf(groups: Groups, id: string): string | undefined {
  for (const [g, ids] of Object.entries(groups)) if (ids.includes(id)) return g;
  return undefined;
}

/** `ids` plus every member of the groups they belong to (clicking one card of a group takes the whole group). */
export function expandSelection(groups: Groups, ids: Iterable<string>): Set<string> {
  const out = new Set(ids);
  for (const id of [...out]) {
    const g = groupOf(groups, id);
    if (g) for (const m of groups[g]!) out.add(m);
  }
  return out;
}

/** The smallest unused group id. */
export function nextGroupId(groups: Groups): string {
  for (let n = 1; ; n++) if (!(`g${n}` in groups)) return `g${n}`;
}

/** Makes one group of `ids` (and of the groups they touch); fewer than two cards leave `groups` as it is. */
export function groupCards(groups: Groups, ids: Iterable<string>, newId: string): Groups {
  const all = expandSelection(groups, ids);
  if (all.size < 2) return groups;
  const next: Groups = {};
  for (const [g, members] of Object.entries(groups)) {
    const rest = members.filter((m) => !all.has(m));
    if (rest.length >= 2) next[g] = rest;
  }
  next[newId] = [...all];
  return next;
}

/** Dissolves every group that holds one of `ids`; the cards stay where they are. */
export function ungroupCards(groups: Groups, ids: Iterable<string>): Groups {
  const hit = new Set<string>();
  for (const id of ids) {
    const g = groupOf(groups, id);
    if (g) hit.add(g);
  }
  if (hit.size === 0) return groups;
  const next: Groups = {};
  for (const [g, members] of Object.entries(groups)) if (!hit.has(g)) next[g] = members;
  return next;
}

/** Drops members that are not in `existing`; a group left with fewer than two cards is dissolved. */
export function pruneGroups(groups: Groups, existing: (id: string) => boolean): Groups {
  let changed = false;
  const next: Groups = {};
  for (const [g, members] of Object.entries(groups)) {
    const kept = members.filter(existing);
    if (kept.length !== members.length) changed = true;
    if (kept.length >= 2) next[g] = kept;
    else changed = true;
  }
  return changed ? next : groups;
}

/** Reads stored groups field by field: unknown cards are dropped, a card keeps only its first group. */
export function parseGroups(raw: unknown, items: Record<string, unknown>): Groups {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const taken = new Set<string>();
  const out: Groups = {};
  for (const [g, members] of Object.entries(raw)) {
    if (!Array.isArray(members)) continue;
    const ids: string[] = [];
    for (const m of members) {
      if (typeof m !== "string" || !(m in items) || taken.has(m)) continue;
      taken.add(m);
      ids.push(m);
    }
    if (ids.length >= 2) out[g] = ids;
  }
  return out;
}
