// The repository transport: who makes the HTTP call. Web: a fetch-based GitHub REST client in the
// renderer. Desktop: a preload call into Electron main, which adds the token. The engine sees only
// this interface (docs/GIT-SYNC.md section 6).

/** A git object id in lower-case hex (40 characters for SHA-1 repos). */
export type GitSha = string;

/** Tree entry modes the engine reads. It writes only `100644` (files). */
export type GitFileMode = "100644" | "100755" | "120000" | "160000" | "040000";

/** Who can see the repo, as GitHub reports it. */
export type RepoVisibility = "public" | "private" | "internal";

/** The repo and branch a vault is connected to. */
export interface RepoTarget {
  readonly owner: string;
  readonly name: string;
  /** Branch to sync; the repo's default branch at connect time. */
  readonly branch: string;
}

/** `GET /repos/{owner}/{repo}`, reduced to what the engine and the settings page use. */
export interface RepoInfo {
  readonly owner: string;
  readonly name: string;
  readonly visibility: RepoVisibility;
  readonly defaultBranch: string;
  /** The token may push (Contents: write). */
  readonly canPush: boolean;
}

/** One entry of a recursive tree listing. */
export interface TreeEntry {
  /** Repo-relative path, `/`-separated, no leading slash. */
  readonly path: string;
  readonly mode: GitFileMode;
  readonly type: "blob" | "tree" | "commit";
  readonly sha: GitSha;
  /** Bytes, for blobs. */
  readonly size?: number;
}

/** A whole tree, flattened. */
export interface RemoteTree {
  readonly sha: GitSha;
  /** Every blob entry (tree entries may be left out). Order unspecified. */
  readonly entries: readonly TreeEntry[];
}

/** A commit, reduced to what the engine and the history view use. */
export interface CommitInfo {
  readonly sha: GitSha;
  readonly tree: GitSha;
  readonly parents: readonly GitSha[];
  readonly message: string;
  /** Author date as GitHub returns it (ISO-8601). */
  readonly authorDate: string;
}

/** `GET compare/{base}...{head}`, reduced to the status. */
export type CommitRelation = "ahead" | "identical" | "behind" | "diverged";

/** One change of a tree request, relative to its base tree. */
export type TreeChange =
  /** A UTF-8 text file sent inline. */
  | { readonly path: string; readonly mode: "100644"; readonly text: string }
  /** An existing blob (created with `createBlob`, or already in the repo). */
  | { readonly path: string; readonly mode: GitFileMode; readonly sha: GitSha }
  /** Removes the path from the tree. */
  | { readonly path: string; readonly delete: true };

/** `POST git/trees`. */
export interface CreateTreeRequest {
  /** Tree the changes apply to; `null` builds a tree from the changes alone. */
  readonly baseTree: GitSha | null;
  readonly changes: readonly TreeChange[];
}

/** `POST git/commits`. The author is the GitHub user of the token. */
export interface CreateCommitRequest {
  readonly message: string;
  readonly tree: GitSha;
  /** Empty only for the first commit of an empty repo. */
  readonly parents: readonly GitSha[];
}

/** Moves the branch to `sha` only if it still points at `expected` (fast-forward check). */
export interface UpdateRefRequest {
  readonly branch: string;
  readonly sha: GitSha;
  /** The head the commit was built on; `null` when the branch did not exist (empty repo). */
  readonly expected: GitSha | null;
}

/** Result of `updateRef`. `remote-moved`: the branch no longer points at `expected`; nothing changed. */
export type UpdateRefResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: "remote-moved" };

/** One page of the commits that touched a path, newest first (history view). */
export interface PathHistoryPage {
  readonly commits: readonly CommitInfo[];
  /** Cursor for the next page, or `null` at the end. */
  readonly next: string | null;
}

/**
 * Everything the engine asks of the remote. Methods map one-to-one to allowlisted operations; an
 * implementation never accepts a raw URL, header or another repo than the connected one. Failures
 * reject with an object matching `GitSyncErrorInfo` (`errors.ts`). Implementations own timeouts and
 * retry with backoff for transient failures; the engine never waits on a timer.
 */
export interface RepoTransport {
  /** Repo facts, read on connect and at the start of every sync (visibility re-check). */
  getRepo(): Promise<RepoInfo>;
  /** Commit the branch points at, or `null` when the branch does not exist (empty repo). */
  getHead(branch: string): Promise<GitSha | null>;
  getCommit(sha: GitSha): Promise<CommitInfo>;
  /**
   * How `head` relates to `base` (one request). `ahead`/`identical`: `head` continues `base`. `behind`/`diverged`:
   * it does not (also when GitHub no longer knows `base`). Failures reject like any other call.
   */
  compareCommits(base: GitSha, head: GitSha): Promise<CommitRelation>;
  /** The full tree, recursively. Rejects with `invalid-response` if the listing was truncated. */
  getTree(sha: GitSha): Promise<RemoteTree>;
  /** Raw bytes of a blob. Blobs are immutable, so callers may cache by sha. */
  getBlob(sha: GitSha): Promise<Uint8Array>;
  /**
   * Optional batch read of many blobs (fewer requests than one `getBlob` each). Returns the blobs it could read;
   * ids missing from the result are read with `getBlob`. The engine checks each result against its blob id.
   */
  getBlobs?(shas: readonly GitSha[], check?: () => void): Promise<ReadonlyMap<GitSha, Uint8Array>>;
  /** Uploads bytes that cannot go inline (binary attachments); returns the blob sha. */
  createBlob(bytes: Uint8Array): Promise<GitSha>;
  createTree(request: CreateTreeRequest): Promise<GitSha>;
  createCommit(request: CreateCommitRequest): Promise<GitSha>;
  updateRef(request: UpdateRefRequest): Promise<UpdateRefResult>;
  /** Commits that touched `path` reachable from `branch` (a branch name, or a commit sha), newest first. `cursor` from the previous page. */
  listPathHistory(branch: string, path: string, cursor?: string | null): Promise<PathHistoryPage>;
}
