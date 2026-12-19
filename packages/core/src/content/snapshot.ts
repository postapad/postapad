// The plugin snapshot (docs/PLUGINS.md 6.1): note summaries, items and the resolved link graph of the
// readable vault, stamped with one vault revision, served in pages with an opaque cursor that pins
// that revision, plus the change delta between two snapshots. Items and fingerprints come from
// `item-ops.ts` (shared corpus `fixtures/plugin-ops/`).
// Pure TypeScript: no DOM, Node or Electron APIs.

import { isArchived, isPinned, noteColor, noteShape, noteTopics } from "../format/accessors";
import { parseNote } from "../format/parse";
import { createBacklinkIndex } from "../links/backlinks";
import { findLinks } from "../links/find";
import type { NoteLinkTarget } from "../links/types";
import { noteDates } from "./dates";
import { bodyItems, noteKeyValues, type NoteItem } from "./item-ops";
import { findLabelMatches, noteLabelSet, type LabelSet } from "./labels";
import { markdownBody } from "./markdown-body";
import { displayTitle } from "./title";

/** One readable note as the host hands it to `buildSnapshot`. */
export interface SnapshotNoteInput {
  /** The note id plugins use (`items.apply` `noteId`). */
  readonly id: string;
  readonly text: string;
  /** Group path, `/`-separated; empty for the top level. */
  readonly group: string;
  /** The note's storage revision. */
  readonly rev: string;
}

export interface SnapshotNoteSummary {
  readonly id: string;
  readonly title: string;
  readonly group: string;
  readonly topics: readonly string[];
  /** Label names used in the note body, first occurrence order, without brackets. */
  readonly labels: readonly string[];
  readonly start: string | null;
  readonly due: string | null;
  /** Effective color and shape (the format default when the key is absent). */
  readonly color: string;
  readonly shape: string;
  readonly pinned: boolean;
  readonly archived: boolean;
  /** Frontmatter keys the format does not know with scalar values (`noteKeyValues`), e.g. `status`. */
  readonly keys: Readonly<Record<string, string | number | boolean>>;
  readonly rev: string;
}

export interface SnapshotLink {
  readonly from: string;
  readonly to: string;
}

/** A whole snapshot, held by the host while a plugin pages through it. */
export interface NotesSnapshot {
  readonly rev: string;
  readonly notes: readonly SnapshotNoteSummary[];
  readonly items: readonly NoteItem[];
  readonly links: readonly SnapshotLink[];
  /** Existing groups with no readable note in them or below (sorted); a group that holds notes is known from them. */
  readonly emptyGroups: readonly string[];
}

export interface NotesSnapshotPage extends NotesSnapshot {
  /** Cursor of the next page; null on the last page. */
  readonly cursor: string | null;
}

export interface NotesSnapshotDelta {
  readonly rev: string;
  readonly fromRev: string;
  /** The empty groups now (the whole list, not a change). */
  readonly emptyGroups: readonly string[];
  /** Changed or new notes, each with all its items and outgoing links. */
  readonly notes: readonly SnapshotNoteSummary[];
  readonly items: readonly NoteItem[];
  readonly links: readonly SnapshotLink[];
  /** Ids of notes that left the snapshot. */
  readonly removed: readonly string[];
}

export const SNAPSHOT_PAGE_MAX = 5000;

/**
 * Builds the snapshot of `notes` at vault revision `rev`. `labelSet` is the vault's label set; each
 * note adds its local labels. Links are note links and note embeds that resolve to exactly one note
 * of `notes` (FORMAT.md 6.3), without self links, one edge per pair in first-occurrence order.
 */
export function buildSnapshot(
  rev: string,
  notes: readonly SnapshotNoteInput[],
  labelSet: LabelSet = [],
  groups: readonly string[] = [],
): NotesSnapshot {
  const summaries: SnapshotNoteSummary[] = [];
  const items: NoteItem[] = [];
  const index = createBacklinkIndex();
  const targets: { id: string; targets: NoteLinkTarget[] }[] = [];
  for (const input of notes) {
    const note = parseNote(input.text);
    const known = note.metadata.known;
    const body = markdownBody(note);
    const set = noteLabelSet(known, labelSet);
    const names: string[] = [];
    for (const m of findLabelMatches(body, set)) if (!names.includes(m.name)) names.push(m.name);
    const dates = noteDates(known);
    summaries.push({
      id: input.id,
      title: displayTitle(note),
      group: input.group,
      topics: [...noteTopics(known)],
      labels: names,
      start: dates.start,
      due: dates.due,
      color: noteColor(known),
      shape: noteShape(known),
      pinned: isPinned(known),
      archived: isArchived(known),
      keys: noteKeyValues(note),
      rev: input.rev,
    });
    if (body !== "") items.push(...bodyItems(input.id, body, set));
    const scan = findLinks(body);
    index.update({
      key: input.id,
      id: note.id,
      title: displayTitle(note),
      trashed: false,
      links: scan.notes,
      embeds: scan.noteEmbeds,
    });
    targets.push({
      id: input.id,
      targets: [
        ...scan.notes.map((l) => l.target),
        ...scan.noteEmbeds.map((e): NoteLinkTarget => ({ kind: "id", id: e.id })),
      ],
    });
  }
  const links: SnapshotLink[] = [];
  for (const { id, targets: list } of targets) {
    const seen = new Set<string>();
    for (const target of list) {
      const r = index.resolve(target);
      const to = r.keys[0];
      if (r.state !== "ok" || to === undefined || to === id || seen.has(to)) continue;
      seen.add(to);
      links.push({ from: id, to });
    }
  }
  return { rev, notes: summaries, items, links, emptyGroups: emptyGroupsOf(groups, notes) };
}

/** The `groups` that no note sits in or below, sorted and without duplicates (the top level, "", is never one). */
export function emptyGroupsOf(
  groups: readonly string[],
  notes: readonly { readonly group: string }[],
): string[] {
  const used = new Set<string>();
  for (const n of notes) {
    let g = n.group;
    while (g !== "" && !used.has(g)) {
      used.add(g);
      const i = g.lastIndexOf("/");
      g = i < 0 ? "" : g.slice(0, i);
    }
  }
  return [...new Set(groups)].filter((g) => g !== "" && !used.has(g)).sort();
}

/** The cursor of the page that starts at note `start` of the snapshot at `rev`. */
function cursorOf(rev: string, start: number): string {
  return `${String(start)}:${rev}`;
}

/**
 * One page of `snapshot`: up to `limit` notes (clamped to 1-5000) from the cursor on (from the start
 * when `cursor` is null), with their items and outgoing links. Null when the cursor is malformed or
 * belongs to another revision (the plugin starts again).
 */
export function snapshotPage(
  snapshot: NotesSnapshot,
  cursor: string | null,
  limit: number = SNAPSHOT_PAGE_MAX,
): NotesSnapshotPage | null {
  let start = 0;
  if (cursor !== null) {
    const m = /^(0|[1-9][0-9]{0,8}):/.exec(cursor);
    if (!m || cursor.slice(m[0].length) !== snapshot.rev) return null;
    start = Number(m[1]);
    if (start >= snapshot.notes.length) return null;
  }
  const size = Math.min(SNAPSHOT_PAGE_MAX, Math.max(1, Math.floor(limit) || 1));
  const notes = snapshot.notes.slice(start, start + size);
  const ids = new Set(notes.map((n) => n.id));
  const end = start + notes.length;
  return {
    rev: snapshot.rev,
    notes,
    items: snapshot.items.filter((i) => ids.has(i.noteId)),
    links: snapshot.links.filter((l) => ids.has(l.from)),
    emptyGroups: snapshot.emptyGroups,
    cursor: end < snapshot.notes.length ? cursorOf(snapshot.rev, end) : null,
  };
}

/**
 * The change from `before` to `after`: every note that is new or whose summary, items or outgoing
 * links differ (with all of its items and links), and the ids of notes that are gone.
 */
export function snapshotDelta(before: NotesSnapshot, after: NotesSnapshot): NotesSnapshotDelta {
  const state = (s: NotesSnapshot): Map<string, string> => {
    const items = new Map<string, NoteItem[]>();
    for (const i of s.items) {
      const list = items.get(i.noteId);
      if (list) list.push(i);
      else items.set(i.noteId, [i]);
    }
    const links = new Map<string, SnapshotLink[]>();
    for (const l of s.links) {
      const list = links.get(l.from);
      if (list) list.push(l);
      else links.set(l.from, [l]);
    }
    return new Map(
      s.notes.map((n) => [n.id, JSON.stringify([n, items.get(n.id) ?? [], links.get(n.id) ?? []])]),
    );
  };
  const old = state(before);
  const now = state(after);
  const changed = new Set(
    after.notes.filter((n) => old.get(n.id) !== now.get(n.id)).map((n) => n.id),
  );
  return {
    rev: after.rev,
    fromRev: before.rev,
    emptyGroups: after.emptyGroups,
    notes: after.notes.filter((n) => changed.has(n.id)),
    items: after.items.filter((i) => changed.has(i.noteId)),
    links: after.links.filter((l) => changed.has(l.from)),
    removed: before.notes.filter((n) => !now.has(n.id)).map((n) => n.id),
  };
}
