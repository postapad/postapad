// Repo layout constants (docs/GIT-SYNC.md section 2). Values only; no logic.

/** Lines of the `.gitignore` written at the repo root on the first push, only when the repo has none. */
export const GITIGNORE_LINES = [
  ".postapad/tmp/",
  ".postapad/lock",
  ".postapad/scan-index.json",
  ".postapad/recovered/",
  ".postapad/revisions/",
  ".postapad/git/",
] as const;

/**
 * Path prefixes (or exact paths) the engine never commits, pulls or deletes, whatever the
 * `.gitignore` says. A prefix ends with `/`.
 */
export const NEVER_COMMITTED = GITIGNORE_LINES;

/** A file larger than this (bytes, 50 MiB) is never committed; it is reported as skipped. */
export const MAX_COMMIT_FILE_BYTES = 50 * 1024 * 1024;

/** A committed file larger than this (bytes, 25 MiB) gets a warning in the sync report. */
export const WARN_COMMIT_FILE_BYTES = 25 * 1024 * 1024;

/** How many times one sync re-fetches the remote head after the ref moved before it gives up. */
export const MAX_SYNC_ROUNDS = 5;

/** Upper bounds of one tree request with inline content during a push (first push of a large vault). */
export const PUSH_CHUNK_MAX_FILES = 500;
export const PUSH_CHUNK_MAX_BYTES = 5 * 1024 * 1024;

/** Prefix of the Web Lock that elects the one window or tab syncing a vault. */
export const SYNC_LOCK_PREFIX = "postapad:git-sync:";

/** Name of the sync lock of one vault: the prefix followed by the vault id. */
export type SyncLockName = `postapad:git-sync:${string}`;

/** Title prefix of the copy that keeps the local version of a conflicting note. Stored data: never translated. */
export const CONFLICT_TITLE_PREFIX = "Conflict: ";

/** Code points of the original title kept in a conflict copy's title (as for recovered copies). */
export const CONFLICT_TITLE_MAX_CODE_POINTS = 80;

/** Kinds of repo paths the engine knows (docs/GIT-SYNC.md section 3). */
export type RepoPathKind =
  /** `.md` file in a note location that is a note (valid frontmatter with an id). */
  | "note"
  /** `.md` file in a note location that is not a note, or a duplicate id. Never rewritten. */
  | "foreign"
  /** `attachments/<ID>/<name>`. */
  | "attachment"
  /** `.postapad/trash/notes/<ID>/<file name>`. */
  | "trash-note"
  /** `.postapad/trash/notes/<ID>/trash.json`. */
  | "trash-meta"
  /** `.postapad/trash/attachments/<ID>/<name>`. */
  | "trash-attachment"
  /** `.postapad/blobs/<ID>.json`. */
  | "blob-meta"
  /** `.postapad/vault.json`. */
  | "vault-json"
  /** `.postapad/<name>` on the vault file allowlist (`labels.json`). */
  | "vault-file"
  /** `.postapad/skills/<id>.md`: one edited AI skill file (docs/FORMAT.md section 5.5). */
  | "skill-file"
  /** `.gitignore` at the repo root. */
  | "gitignore"
  /** Matches the never-committed list. */
  | "ignored"
  /** Anything else (non-`.md` user files, unknown `.postapad` files). Kept in the tree untouched. */
  | "other";
