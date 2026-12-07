// The repository's view of a note (docs/GIT-SYNC.md section 11): the commits that touched its path, its text at a
// commit, notes that were deleted from the repository, and the rules for the "earlier history" line and a recovered
// note. Pure over a `RepoTransport`; no DOM, no storage.
import {
  RECOVERED_TITLE_PREFIX,
  copyTitle,
  createNoteText,
  parseNote,
  updateMetadata,
  type Ulid,
} from "@postapad/core";
import type {
  CommitInfo,
  GitSha,
  RepoTransport,
  SyncState,
  SyncStateStore,
} from "@postapad/git-sync";

const DAY_MS = 24 * 60 * 60 * 1000;
const utf8 = new TextDecoder();

/** The repo path of a note at the base commit, or `null` when it was never synced. */
export async function notePathAtBase(
  store: SyncStateStore,
  vaultId: string,
  state: SyncState | null,
  noteId: string,
): Promise<string | null> {
  if (state?.base == null) return null;
  const index = await store.loadBaseIndex(vaultId, state.base.commit);
  const id = noteId.toUpperCase();
  return index?.entries.find((e) => e.noteId?.toUpperCase() === id)?.path ?? null;
}

/**
 * The "earlier history is not in the repository" line applies when the vault was connected clearly after the note
 * was created (more than one day).
 */
export const earlierHistoryNotInRepo = (connectedAt: number, createdAt: number): boolean =>
  connectedAt - createdAt > DAY_MS;

export interface HistoryPage {
  readonly commits: readonly CommitInfo[];
  readonly next: string | null;
}

export const listHistory = (
  transport: RepoTransport,
  branch: string,
  path: string,
  cursor: string | null = null,
): Promise<HistoryPage> => transport.listPathHistory(branch, path, cursor);

/** A commit of a note's history and the repo path the note had in it. */
export interface NoteCommit {
  readonly commit: CommitInfo;
  readonly path: string;
}

export interface NoteHistoryPage {
  readonly items: readonly NoteCommit[];
  /** Opaque; `null` when there is nothing older. */
  readonly next: string | null;
}

/** Blobs read to find a renamed note's old path when no file moved unchanged. */
const MAX_RENAME_PROBES = 5;

interface NoteCursor {
  /** The path whose history is listed. */
  path: string;
  /** Branch name, or the commit to start from after a rename. */
  ref: string;
  /** The transport's own cursor for this path, `null` for its first page. */
  c: string | null;
  /** The oldest commit seen so far on this path. */
  last: string | null;
}

/** Whether a file's text is the note `wantedUpper` (an unreadable or id-less file is not held against it). */
function idVerdict(text: string, wantedUpper: string): "same" | "other" {
  try {
    const id = parseNote(text).id;
    return id !== null && id.toUpperCase() !== wantedUpper ? "other" : "same";
  } catch {
    return "same";
  }
}

/**
 * Where the note was before the commit `lastSha` created `path`: the file that disappeared in that commit and carries
 * the same note id (a pure move has the same blob; otherwise at most `MAX_RENAME_PROBES` blobs are read). Four
 * requests plus the probes. `null` when the commit has no parent or no such file.
 */
export async function previousNotePath(
  transport: RepoTransport,
  lastSha: string,
  path: string,
  noteId: string,
): Promise<{ path: string; parent: GitSha } | null> {
  const commit = await transport.getCommit(lastSha);
  const parentSha = commit.parents[0];
  if (parentSha === undefined) return null;
  const parent = await transport.getCommit(parentSha);
  const now = await transport.getTree(commit.tree);
  const before = await transport.getTree(parent.tree);
  const created = now.entries.find((e) => e.path === path);
  if (created === undefined || before.entries.some((e) => e.path === path)) return null;
  const here = new Set(now.entries.map((e) => e.path));
  const gone = before.entries.filter((e) => isNotePath(e.path) && !here.has(e.path));
  const wanted = noteId.toUpperCase();
  // The new file must be this note: a path can be reused by another note after the first one was deleted.
  if (idVerdict(utf8.decode(await transport.getBlob(created.sha)), wanted) === "other") return null;
  const moved = gone.find((e) => e.sha === created.sha);
  if (moved) return { path: moved.path, parent: parentSha };
  const dir = groupOfPath(path);
  const rank = (e: { path: string }): number =>
    e.path.toUpperCase().includes(wanted) ? 0 : groupOfPath(e.path) === dir ? 1 : 2;
  const ranked = [...gone].sort((a, b) => rank(a) - rank(b)); // stable: tree order within a rank
  for (const e of ranked.slice(0, MAX_RENAME_PROBES)) {
    try {
      const id = parseNote(utf8.decode(await transport.getBlob(e.sha))).id;
      if (id !== null && id.toUpperCase() === wanted) return { path: e.path, parent: parentSha };
    } catch {
      // not a readable note: not the one
    }
  }
  return null;
}

/**
 * One page of a note's repository history that follows renames and moves (the note is the frontmatter `id`, not
 * the path). A page is one transport page of one path. When a path's history ends, the next cursor continues with
 * the note's previous path, found in the parent of the commit that created the current one.
 */
export async function listNoteHistory(
  transport: RepoTransport,
  branch: string,
  path: string,
  noteId: string,
  cursor: string | null = null,
): Promise<NoteHistoryPage> {
  const cur: NoteCursor =
    cursor === null
      ? { path, ref: branch, c: null, last: null }
      : (JSON.parse(cursor) as NoteCursor);
  const page = await transport.listPathHistory(cur.ref, cur.path, cur.c);
  let items = page.commits.map((commit) => ({ commit, path: cur.path }));
  const wanted = noteId.toUpperCase();
  // A path is not an identity: another note may have lived there before (it was deleted and the name reused).
  // When the oldest commit of the page holds a different note, cut the page at the first commit that does.
  const oldest = items.at(-1);
  if (oldest !== undefined) {
    const own = async (c: CommitInfo): Promise<boolean> => {
      const text = await textAt(transport, c, cur.path);
      return text !== null && idVerdict(text, wanted) === "same";
    };
    if (!(await own(oldest.commit))) {
      let n = 0;
      while (n < items.length && (await own(items[n]!.commit))) n++;
      items = items.slice(0, n);
      return { items, next: null };
    }
  }
  const last = page.commits.at(-1)?.sha ?? cur.last;
  if (page.next !== null) return { items, next: JSON.stringify({ ...cur, c: page.next, last }) };
  if (last === null) return { items, next: null };
  const prev = await previousNotePath(transport, last, cur.path, noteId);
  if (prev === null) return { items, next: null };
  const next: NoteCursor = { path: prev.path, ref: prev.parent, c: null, last: null };
  return { items, next: JSON.stringify(next) };
}

async function blobAt(
  transport: RepoTransport,
  tree: GitSha,
  path: string,
): Promise<GitSha | null> {
  const t = await transport.getTree(tree);
  return t.entries.find((e) => e.path === path)?.sha ?? null;
}

/** The text of `path` at `commit`, or `null` when the commit has no such file (the commit removed it). */
export async function textAt(
  transport: RepoTransport,
  commit: CommitInfo,
  path: string,
): Promise<string | null> {
  const sha = await blobAt(transport, commit.tree, path);
  return sha === null ? null : utf8.decode(await transport.getBlob(sha));
}

export interface DeletedNote {
  readonly path: string;
  /** The last commit that still had the file. */
  readonly commit: CommitInfo;
  readonly sha: GitSha;
}

const isNotePath = (p: string): boolean =>
  p.endsWith(".md") && !p.startsWith(".") && !p.includes("/.") && !p.startsWith("attachments/");

export interface DeletedPage {
  readonly notes: DeletedNote[];
  /** Cursor for older commits, `null` at the start of the history. */
  readonly next: string | null;
}

/**
 * Note files that disappeared from the branch within `limit` commits (first parents) from the head, or from the
 * commit named by `cursor`; newest deletion first. One tree request per commit.
 */
export async function findDeletedNotes(
  transport: RepoTransport,
  branch: string,
  cursor: string | null = null,
  limit = 20,
): Promise<DeletedPage> {
  const start = cursor ?? (await transport.getHead(branch));
  if (start === null) return { notes: [], next: null };
  const notes: DeletedNote[] = [];
  const seen = new Set<string>();
  let newer = await transport.getCommit(start);
  let newerFiles = new Set((await transport.getTree(newer.tree)).entries.map((e) => e.path));
  for (let i = 0; i < limit && newer.parents.length > 0; i++) {
    const older = await transport.getCommit(newer.parents[0]!);
    const tree = await transport.getTree(older.tree);
    for (const e of tree.entries)
      if (isNotePath(e.path) && !newerFiles.has(e.path) && !seen.has(e.path)) {
        seen.add(e.path);
        notes.push({ path: e.path, commit: older, sha: e.sha });
      }
    newer = older;
    newerFiles = new Set(tree.entries.map((e) => e.path));
  }
  return { notes, next: newer.parents.length > 0 ? newer.sha : null };
}

export const readBlobText = async (transport: RepoTransport, sha: GitSha): Promise<string> =>
  utf8.decode(await transport.getBlob(sha));

/** The group (folder) of a repo path, `""` for the vault root. */
export const groupOfPath = (path: string): string => path.split("/").slice(0, -1).join("/");

/** The text of a note restored from the repository as a new note: a new id, the title marked `Recovered:`. */
export function recoveredNoteText(text: string, newId: string, isoNow: string): string {
  const title = copyTitle(text, RECOVERED_TITLE_PREFIX);
  try {
    const parsed = parseNote(text);
    if (parsed.id !== null && parsed.readOnly === null)
      return updateMetadata(
        text,
        { id: newId as Ulid, title, updated: isoNow },
        { allowIdChange: true },
      );
  } catch {
    // not editable: a new frontmatter goes around the whole text
  }
  return createNoteText({ id: newId as Ulid, created: isoNow, updated: isoNow, title }, text);
}
