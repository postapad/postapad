// Link model types (docs/FORMAT.md §6.3, link convention 1): note links `[[target|text]]`,
// URL links (standard Markdown), quotes, embeds `![[name]]` (§6.5), and the derived backlink
// index contract.
// Pure TypeScript: no DOM, Node or Electron APIs.

import type { Ulid } from "../format/types";

/** Version of the link convention described in FORMAT.md §6.3. */
export const LINK_CONVENTION_VERSION = 1;

/** What a note link points at. */
export type NoteLinkTarget =
  /** Target is a ULID: identity (rename-safe). `id` is upper case. */
  | { readonly kind: "id"; readonly id: Ulid }
  /** Any other target: matched against display titles (compatibility; not rename-safe). */
  | { readonly kind: "title"; readonly title: string };

/** One `[[...]]` occurrence in a note body. */
export interface NoteLink {
  /** UTF-16 offset of the first `[` in the body. */
  readonly from: number;
  /** UTF-16 offset just after the closing `]]`. */
  readonly to: number;
  readonly target: NoteLinkTarget;
  /** Text after `#` in the target part, unescaped and trimmed; `null` when absent or empty. */
  readonly anchor: string | null;
  /** Display text after the separator, unescaped and trimmed; `null` when absent or empty. */
  readonly text: string | null;
  /** True when the link is the whole first line of a block quote (a quote of the target). */
  readonly quote: boolean;
}

/** How a URL link is written. */
export type UrlLinkKind =
  /** `[text](url)` or `![alt](url)`. */
  | "inline"
  /** `<scheme:...>` or `<user@example.com>`. */
  | "autolink"
  /** A bare `https://...`, `http://...` or `www....` in text (GFM autolink). */
  | "bare"
  /** A link reference definition line `[label]: url`. */
  | "definition";

/** One URL link occurrence in a note body. */
export interface UrlLink {
  /** UTF-16 offset of the construct start in the body (`!` of an image, `[`, `<` or the URL). */
  readonly from: number;
  /** UTF-16 offset just after the construct. */
  readonly to: number;
  readonly kind: UrlLinkKind;
  /** Destination as written, without `<` `>` around it and with backslash escapes removed. */
  readonly href: string;
  /** The URL to open: `href`, `http://` + `href` for `www.`, `mailto:` + `href` for an email autolink. */
  readonly url: string;
  /** `![alt](url)`: an image. Postapad never loads a remote image by itself. */
  readonly image: boolean;
  /** `url` may be opened (outside the app window): `http://`, `https://` or `mailto:`, no control characters. */
  readonly openable: boolean;
}

/** A block quote whose first line is a single note link: a quote of that note. */
export interface QuoteBlock {
  /** Index of the quote's link in `LinkScan.notes`. */
  readonly link: number;
  /** UTF-16 offset of the first quote line in the body. */
  readonly from: number;
  /** UTF-16 offset of the end of the last quote line, before its line ending. */
  readonly to: number;
  /** The quoted lines after the first, one quote marker (`>` plus one optional space) removed, joined by `\n`. */
  readonly text: string;
}

/**
 * One embed `![[name]]` in a note body (FORMAT.md §6.5): an attached file of the note shown inside
 * it. An embed is never a note link.
 */
export interface Embed {
  /** UTF-16 offset of the `!` in the body. */
  readonly from: number;
  /** UTF-16 offset just after the closing `]]`. */
  readonly to: number;
  /** Attachment name: the inside, escapes removed and trimmed (never empty). */
  readonly name: string;
  /** Alone on a paragraph line (only spaces and tabs before it, whitespace after it): shown as a box. */
  readonly block: boolean;
}

/**
 * One note embed `![[ID|text]]` in a note body (FORMAT.md §6.6): another note, or a section of it,
 * shown here as if its text were written in this place. It is not a note link and not an
 * attachment embed, but resolves like an id link and counts as a backlink and a graph edge.
 */
export interface NoteEmbed {
  /** UTF-16 offset of the `!` in the body. */
  readonly from: number;
  /** UTF-16 offset just after the closing `]]`. */
  readonly to: number;
  /** Upper-case id of the embedded note. */
  readonly id: Ulid;
  /** Heading after `#`, unescaped and trimmed; `null` when absent or empty. */
  readonly anchor: string | null;
  /** Display text after the separator, unescaped and trimmed; `null` when absent or empty. */
  readonly text: string | null;
  /**
   * A block note embed: alone on its line, indented at most three spaces, paragraph text at the
   * top level (not a heading, table row, list item or block quote, not a lazy continuation line).
   * Only block note embeds can be expanded.
   */
  readonly block: boolean;
}

/** Every link and embed of one note body, in body order. */
export interface LinkScan {
  readonly notes: readonly NoteLink[];
  readonly urls: readonly UrlLink[];
  readonly quotes: readonly QuoteBlock[];
  /** Attachment embeds (§6.5). */
  readonly embeds: readonly Embed[];
  /** Note embeds (§6.6). */
  readonly noteEmbeds: readonly NoteEmbed[];
}

/** Resolution state of a note link (FORMAT.md §6.3.4). */
export type LinkState =
  /** Exactly one note outside the trash matches. */
  | "ok"
  /** The only matches are in the trash. */
  | "trashed"
  /** No note matches. */
  | "missing"
  /** Id link: several notes share the id (FORMAT.md §4). Title link: several notes have the title. */
  | "ambiguous";

/** A note as the backlink index sees it. */
export interface LinkSource {
  /** Stable key of the note in the vault: its id, or its vault path when unadopted. */
  readonly key: string;
  /** Valid `id`, or `null` for an unadopted note. */
  readonly id: Ulid | null;
  /** Display title (FORMAT.md §3.5), used to resolve title links. */
  readonly title: string;
  /** In the trash: its own links are not indexed, links to it resolve as `trashed`. */
  readonly trashed: boolean;
  /** The note links of its body (`findLinks(body).notes`). */
  readonly links: readonly NoteLink[];
  /** The note embeds of its body (`findLinks(body).noteEmbeds`); they count as backlinks and graph edges (§6.6). */
  readonly embeds?: readonly NoteEmbed[];
}

/** A link from `source` that resolves to the note asked about. */
export interface Backlink {
  /** `LinkSource.key` of the linking note. */
  readonly source: string;
  /** For a note embed, the equivalent id link (same offsets, `quote` false). */
  readonly link: NoteLink;
  /** True when the reference is a note embed `![[ID]]` (§6.6), false for a note link. */
  readonly embed: boolean;
}

/** A link of one note whose state is not `ok`, with the notes that match it. */
export interface OutgoingProblem {
  readonly link: NoteLink;
  readonly state: Exclude<LinkState, "ok">;
  /** Same as `Resolution.keys` for the link's target. */
  readonly keys: readonly string[];
}

/** Result of resolving a link target against the index. */
export interface Resolution {
  readonly state: LinkState;
  /**
   * Keys of the matching notes outside the trash (several when ambiguous), or of the matching
   * notes in the trash when `state` is `trashed`; empty when missing. Ascending UTF-16 order.
   */
  readonly keys: readonly string[];
}

/**
 * In-memory backlink index (FORMAT.md §6.3.5). Derived from note text like the topic index:
 * never stored, never writes, can be rebuilt at any time. The caller feeds it from the text it
 * already reads (search index, storage events).
 */
export interface BacklinkIndex {
  /** Adds or replaces one note. Cost proportional to the note's old and new links. */
  update(source: LinkSource): void;
  /** Removes a note by key (unknown keys are ignored). */
  remove(key: string): void;
  /** Resolves a target as seen from any note. */
  resolve(target: NoteLinkTarget): Resolution;
  /**
   * Links from other notes outside the trash that resolve (state `ok`) to the note with `key`,
   * ordered by source key, then offset. A note's links to itself are not backlinks.
   */
  backlinks(key: string): Backlink[];
  /**
   * Links of notes outside the trash whose state is not `ok`, ordered by source key, then offset. Note embeds are
   * left out unless `includeEmbeds` is true.
   */
  broken(includeEmbeds?: boolean): (Backlink & { readonly state: Exclude<LinkState, "ok"> })[];
  /**
   * Links of the note with `key` whose state is not `ok`, in body order, with the matching keys.
   * Empty for an unknown or trashed note (its links are not indexed). Same entries as `broken()`
   * for that source, at the cost of the note's own links. Note embeds (shown like the id link they stand for) are
   * included only with `includeEmbeds`.
   */
  brokenFrom(key: string, includeEmbeds?: boolean): OutgoingProblem[];
  /** Number of indexed notes. */
  readonly size: number;
}

/** Signature of the factory an implementation exports as `createBacklinkIndex`. */
export type CreateBacklinkIndex = (sources?: Iterable<LinkSource>) => BacklinkIndex;
