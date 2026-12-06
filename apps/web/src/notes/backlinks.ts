// The app's backlink index (docs/FORMAT.md 6.3.5): derived in memory from the note links found while the
// notes are indexed for search, never stored. The store feeds it from the text it already read (the
// background text indexing and the change events), so no note text is read for links on its own.
import {
  createBacklinkIndex,
  type Backlink,
  type BacklinkIndex,
  type LinkSource,
  type NoteEmbed,
  type NoteLink,
  type NoteLinkTarget,
  type OutgoingProblem,
  type Resolution,
  type Ulid,
} from "@postapad/core";
import type { NoteEntry } from "./model";

let index = createBacklinkIndex();
/** Links per note found in its indexed text; absent until the text was indexed. */
const links = new Map<string, readonly NoteLink[]>();
const embedsOf = new Map<string, readonly NoteEmbed[]>();
const NONE: readonly NoteLink[] = [];
const NO_EMBEDS: readonly NoteEmbed[] = [];
/** Keys the index holds. */
let liveKeys = new Set<string>();

/** Notes in the trash: their links are not reported. */
const trashedIds = new Set<string>();

function toSource(e: NoteEntry): LinkSource {
  if (e.trashedAt === null) trashedIds.delete(e.id);
  else trashedIds.add(e.id);
  return {
    key: e.id,
    id: e.id as Ulid,
    title: e.untitled ? "" : e.title,
    trashed: e.trashedAt !== null,
    links: links.get(e.id) ?? NONE,
    embeds: embedsOf.get(e.id) ?? NO_EMBEDS,
  };
}

/** A note's text was indexed: replace its links (and its title and trash state, from `entry`). */
export function feedLinks(
  entry: NoteEntry,
  found: readonly NoteLink[],
  embeds: readonly NoteEmbed[] = NO_EMBEDS,
): void {
  links.set(entry.id, found);
  embedsOf.set(entry.id, embeds);
  liveKeys.add(entry.id);
  index.update(toSource(entry));
}

/**
 * The entries changed without new text (a summary was read): follow titles and trash state, keep the
 * links found so far, forget notes that are gone. `stale` are the notes whose stored text changed, so
 * the links found earlier no longer hold (their text is indexed again right after).
 */
export function syncEntries(
  entries: ReadonlyMap<string, NoteEntry>,
  stale: ReadonlySet<string>,
): void {
  for (const id of links.keys()) {
    if (!entries.has(id)) {
      links.delete(id);
      embedsOf.delete(id);
    }
  }
  const known = new Set<string>();
  for (const e of entries.values()) {
    known.add(e.id);
    if (stale.has(e.id)) {
      links.delete(e.id);
      embedsOf.delete(e.id);
    }
    index.update(toSource(e));
  }
  for (const id of liveKeys) if (!known.has(id)) index.remove(id);
  liveKeys = known;
}

/** A note is gone from the list. */
export function dropLinks(id: string): void {
  links.delete(id);
  embedsOf.delete(id);
  index.remove(id);
  liveKeys.delete(id);
}

/** Links from other notes outside the trash that resolve to the note with this id. */
export function backlinksOf(id: string): Backlink[] {
  return index.backlinks(id);
}

/**
 * Links of the note with this id that are missing, in the trash or ambiguous, in body order. A note embed whose
 * note cannot be found (missing, in the trash, ambiguous) is listed like the id link it stands for; the index itself
 * does not report embeds as broken.
 */
export function brokenLinksOf(id: string): OutgoingProblem[] {
  const own = index.brokenFrom(id);
  const embeds = embedsOf.get(id);
  if (!embeds || embeds.length === 0 || trashedIds.has(id)) return own;
  const extra: OutgoingProblem[] = [];
  for (const e of embeds) {
    const r = index.resolve({ kind: "id", id: e.id });
    if (r.state === "ok") continue;
    extra.push({
      link: {
        from: e.from,
        to: e.to,
        target: { kind: "id", id: e.id },
        anchor: e.anchor,
        text: e.text,
        quote: false,
      },
      state: r.state,
      keys: r.keys,
    });
  }
  return extra.length === 0 ? own : [...own, ...extra].sort((a, b) => a.link.from - b.link.from);
}

/** What a note link points at, as the index knows the notes now (`keys` are note ids). */
export function resolveLink(target: NoteLinkTarget): Resolution {
  return index.resolve(target);
}

/** Forget everything (tests, closing the store). */
export function resetLinks(): void {
  index = createBacklinkIndex();
  links.clear();
  embedsOf.clear();
  liveKeys = new Set();
  trashedIds.clear();
}

/** The index as it is now, for the link maintenance lists (read only). */
export const currentIndex = (): BacklinkIndex => index;
