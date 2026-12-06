// Reads the notes a note embed needs and builds the vault flattening works on (docs/FORMAT.md 6.6). The pure rules
// (what expands, the limits, the flattened text) live in core; this file only fetches note texts, in a fixed order:
// the embeds of a text are read, then the embeds of what they show, one level at a time, so what is read never
// depends on timing. A note text is read again only when the store reports a new revision.
import {
  createFlattenVault,
  findLinks,
  flattenNote,
  splitNoteSource,
  type FlattenNote,
  type FlattenResult,
  type FlattenVault,
  type Ulid,
} from "@postapad/core";
import { codeModeOf } from "../editor/code-mode";
import { getEntry, getText } from "../notes";

/** Notes read for one flattening, at most (the core limit of 500 expansions needs far fewer distinct notes). */
const MAX_NOTES = 600;
/** Levels of embeds followed: a little more than the core depth limit, so a too-deep embed is still found. */
const MAX_LEVELS = 7;

const cache = new Map<string, { rev: string; text: string }>();

/** The stored text of a note, read again only when its revision changed. */
async function textOf(id: string, rev: string): Promise<string> {
  const hit = cache.get(id);
  if (hit?.rev === rev) return hit.text;
  const r = await getText(id);
  cache.set(id, { rev: r.rev, text: r.text });
  return r.text;
}

/** Forget cached texts (tests, closing the store). */
export function resetVaultCache(): void {
  cache.clear();
}

/** What a read note was when it was read: to notice a change later. */
export function signatureOf(id: string): string {
  const e = getEntry(id);
  return e === undefined ? "missing" : `${e.rev}|${e.trashedAt === null ? "live" : "trash"}`;
}

export interface LoadedVault {
  readonly vault: FlattenVault;
  /** Note id -> signature of every note that was looked at (also missing ones). */
  readonly deps: ReadonlyMap<string, string>;
}

const blockEmbedIds = (body: string): string[] =>
  findLinks(body)
    .noteEmbeds.filter((e) => e.block)
    .map((e) => e.id);

/**
 * Reads the notes embedded, directly or through other notes, in `rootBody` and builds a vault with them and `root`.
 * `root` is the note the text belongs to (its body is the text given, not the stored one).
 */
export async function loadVault(
  root: FlattenNote,
  rootBody: string,
  mapBody?: (id: string, body: string) => string,
): Promise<LoadedVault> {
  const notes = new Map<string, FlattenNote>();
  const deps = new Map<string, string>();
  notes.set(root.id === null ? root.key : root.id.toUpperCase(), root);
  let level: string[] = [rootBody];
  for (let depth = 0; depth < MAX_LEVELS && level.length > 0; depth++) {
    const next: string[] = [];
    for (const body of level) {
      for (const id of blockEmbedIds(body)) {
        if (notes.has(id) || notes.size >= MAX_NOTES) continue;
        const entry = getEntry(id);
        deps.set(id, signatureOf(id));
        if (entry === undefined) continue;
        if (entry.trashedAt !== null) {
          notes.set(id, { key: id, id: id as Ulid, trashed: true, code: false, body: "" });
          continue;
        }
        const text = await textOf(id, entry.rev);
        const code = codeModeOf(text);
        const embedded = splitNoteSource(text).body;
        const shown = code === false && mapBody ? mapBody(id, embedded) : embedded;
        notes.set(id, { key: id, id: id as Ulid, trashed: false, code, body: shown });
        if (code === false) next.push(embedded);
      }
    }
    level = next;
  }
  return { vault: createFlattenVault(notes.values()), deps };
}

/** The flattened body of the note `root` (whose body is `body`), with the notes it needed. */
export async function flattenWithNotes(
  root: FlattenNote,
  body: string,
  mapBody?: (id: string, body: string) => string,
): Promise<FlattenResult & { deps: ReadonlyMap<string, string> }> {
  const { vault, deps } = await loadVault({ ...root, body }, body, mapBody);
  return { ...flattenNote(root.key, vault), deps };
}
