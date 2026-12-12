// The git side of the empty-note prune's history check: a note that was backed up to git may have a commit that holds
// text the note no longer has. Only the candidate's own path is looked at, and only when the vault is connected and
// the note is in the last synced state; reading stops at the first commit with content.
import { isPristine } from "@postapad/core";
import type { RepoTransport, SyncState, SyncStateStore } from "@postapad/git-sync";
import { getGitAccess } from "../git/backup-store";
import { listNoteHistory, notePathAtBase, textAt } from "../git/history/repo-history";

/** `none`: no commit; `blank`: commits with no content; `content`: some commit has content (or too many to check). */
export type RepoHistory = "none" | "blank" | "content";

export interface RepoAccess {
  state: SyncStateStore;
  vaultId: string;
  transport(): Promise<RepoTransport>;
}

/** History pages read before giving up and counting the note as having content. */
const MAX_PAGES = 5;

/** The commit history of one note in the connected repository. Throws when the repository cannot be read. */
export async function repoHistoryOf(access: RepoAccess, noteId: string): Promise<RepoHistory> {
  const st: SyncState | null = await access.state.load(access.vaultId);
  if (st === null) return "none";
  const path = await notePathAtBase(access.state, access.vaultId, st, noteId);
  if (path === null) return "none";
  const transport = await access.transport();
  let cursor: string | null = null;
  let seen = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await listNoteHistory(transport, st.repo.branch, path, noteId, cursor);
    for (const item of res.items) {
      seen = true;
      const text = await textAt(transport, item.commit, item.path);
      if (text !== null && !isPristine(text)) return "content";
    }
    if (res.next === null) return seen ? "blank" : "none";
    cursor = res.next;
  }
  return "content";
}

/** The running app's repository, or null when git backup is not available on this platform. */
function liveAccess(): RepoAccess | null {
  try {
    const { connection, state, vaultId } = getGitAccess();
    return { state, vaultId, transport: () => connection.transport() };
  } catch {
    return null;
  }
}

export async function liveRepoHistory(noteId: string): Promise<RepoHistory> {
  const access = liveAccess();
  return access === null ? "none" : repoHistoryOf(access, noteId);
}
