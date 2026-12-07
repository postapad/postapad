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

/**
 * Note files that disappeared from the branch within its last `limit` commits (first parents), newest deletion first.
 * One tree request per commit.
 */
export async function findDeletedNotes(
  transport: RepoTransport,
  branch: string,
  limit = 20,
): Promise<DeletedNote[]> {
  const head = await transport.getHead(branch);
  if (head === null) return [];
  const out: DeletedNote[] = [];
  const seen = new Set<string>();
  let newer = await transport.getCommit(head);
  let newerFiles = new Set((await transport.getTree(newer.tree)).entries.map((e) => e.path));
  for (let i = 0; i < limit && newer.parents.length > 0; i++) {
    const older = await transport.getCommit(newer.parents[0]!);
    const tree = await transport.getTree(older.tree);
    for (const e of tree.entries)
      if (isNotePath(e.path) && !newerFiles.has(e.path) && !seen.has(e.path)) {
        seen.add(e.path);
        out.push({ path: e.path, commit: older, sha: e.sha });
      }
    newer = older;
    newerFiles = new Set(tree.entries.map((e) => e.path));
  }
  return out;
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
