// Error codes shared by transports, auth providers and the engine (docs/GIT-SYNC.md section 6.3).

export type GitSyncErrorCode =
  /** No token, or the user signed out. */
  | "signed-out"
  /** 401: the token is invalid, expired or revoked. */
  | "unauthorized"
  /** 403 without rate limiting: missing permission, or the repo is archived. */
  | "forbidden"
  /** 404: no such repo, branch or object (GitHub also answers 404 for a repo the token cannot see). */
  | "not-found"
  /** Primary or secondary rate limit; see `retryAfterMs`. */
  | "rate-limited"
  /** The branch moved while the sync was pushing; the engine re-plans. */
  | "remote-moved"
  /** A request or file is larger than the remote accepts. */
  | "too-large"
  /** No connection, DNS failure, connection reset. */
  | "network"
  /** No answer in time. The outcome of a write is unknown; the engine re-reads before retrying. */
  | "timeout"
  /** 5xx after the transport's retries. */
  | "server"
  /** The answer did not have the expected shape (also a truncated tree listing). */
  | "invalid-response"
  /** A storage call failed with something other than `conflict` (which the engine handles). */
  | "storage"
  /** Another window or tab holds the vault's sync lock. */
  | "locked"
  /** The caller cancelled the sync. */
  | "cancelled"
  /** The branch this vault was synced with no longer exists (renamed, deleted, repo recreated). Nothing was changed. */
  | "branch-missing"
  /** The branch no longer continues the history this vault last synced with (force-pushed). Nothing was changed. */
  | "history-rewritten"
  /** The app itself refused the request (desktop main-process fence); never retried. */
  | "blocked";

/** The shape every rejection of a transport, an auth provider or the engine matches. */
export interface GitSyncErrorInfo {
  readonly code: GitSyncErrorCode;
  /** English, for logs and the debug report. Never contains a token, a note title or note text. */
  readonly message: string;
  /** HTTP status, when the failure came from an HTTP answer. */
  readonly status?: number;
  /** For `rate-limited`: how long to wait before the next request, from the response headers. */
  readonly retryAfterMs?: number;
}

/** The rejection of every transport call; matches `GitSyncErrorInfo`. The message never carries a token. */
export class GitSyncError extends Error implements GitSyncErrorInfo {
  readonly code: GitSyncErrorCode;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(
    code: GitSyncErrorCode,
    message: string,
    extra?: { status?: number; retryAfterMs?: number },
  ) {
    super(message);
    this.name = "GitSyncError";
    this.code = code;
    if (extra?.status !== undefined) this.status = extra.status;
    if (extra?.retryAfterMs !== undefined) this.retryAfterMs = extra.retryAfterMs;
  }

  /** The same error from a plain `GitSyncErrorInfo` (for example one that crossed IPC). */
  static from(info: GitSyncErrorInfo): GitSyncError {
    const extra: { status?: number; retryAfterMs?: number } = {};
    if (info.status !== undefined) extra.status = info.status;
    if (info.retryAfterMs !== undefined) extra.retryAfterMs = info.retryAfterMs;
    return new GitSyncError(info.code, info.message, extra);
  }
}
