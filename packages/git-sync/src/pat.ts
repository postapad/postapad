// The `pat` AuthProvider (docs/GIT-SYNC.md sections 6.2 and 9): a pasted fine-grained personal access token limited
// to one repository. The token is checked with one request (`GET /repos/{owner}/{repo}`) before it is kept, and
// kept by an injected `TokenVault` (web: wrapped in IndexedDB or memory only; desktop: Electron main with
// safeStorage). Nothing here logs, and no message ever contains the token.

import type { EpochMs } from "@postapad/core";
import type { AuthProvider, AuthStatus } from "./auth";
import { GitSyncError, type GitSyncErrorCode, type GitSyncErrorInfo } from "./errors";
import type { RepoInfo, RepoTarget, RepoVisibility } from "./transport";

/** The only origin a token is ever sent to. */
export const GITHUB_API_ORIGIN = "https://api.github.com";

/** Prefixes of GitHub tokens: fine-grained PAT, classic PAT, OAuth, user-to-server, refresh, server-to-server. */
export const GITHUB_TOKEN_PREFIXES = [
  "github_pat_",
  "ghp_",
  "gho_",
  "ghu_",
  "ghr_",
  "ghs_",
] as const;

const TOKEN_ANYWHERE = /\b(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/g;

/** Masks every GitHub-token-shaped run in `text` (debug report, logs, error messages). */
export function maskGithubTokens(text: string): string {
  return text.replace(
    TOKEN_ANYWHERE,
    (m) => `${m.startsWith("github_pat_") ? "github_pat_" : m.slice(0, 4)}***`,
  );
}

/** True when `text` contains something shaped like a GitHub token. */
export function containsGithubToken(text: string): boolean {
  TOKEN_ANYWHERE.lastIndex = 0;
  const found = TOKEN_ANYWHERE.test(text);
  TOKEN_ANYWHERE.lastIndex = 0;
  return found;
}

const PAT_SHAPE = /^(?:github_pat_[A-Za-z0-9_]{20,250}|ghp_[A-Za-z0-9]{30,250})$/;

/** The pasted text as a token (surrounding white space removed), or `null` when it is not a personal access token. */
export function normalizePat(raw: string): string | null {
  const t = raw.trim();
  return PAT_SHAPE.test(t) ? t : null;
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

/** GitHub owner (user or organisation) name rules. */
export const isRepoOwner = (s: unknown): s is string => typeof s === "string" && OWNER.test(s);

/** GitHub repository name rules (`.` and `..` are not names). */
export const isRepoName = (s: unknown): s is string =>
  typeof s === "string" && REPO.test(s) && s !== "." && s !== "..";

/** A branch name git accepts (`git check-ref-format --branch`, conservatively). */
export function isBranchName(s: unknown): s is string {
  if (typeof s !== "string" || s.length === 0 || s.length > 255) return false;
  // eslint-disable-next-line no-control-regex -- control characters are exactly what git refuses in a ref name
  if (/[\u0000- \u007f~^:?*[\\]/.test(s)) return false;
  if (s.startsWith("/") || s.endsWith("/") || s.startsWith("-") || s.endsWith(".")) return false;
  if (s.includes("..") || s.includes("//") || s.includes("@{") || s === "@") return false;
  return s
    .split("/")
    .every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));
}

/** Same repository (GitHub compares owner and name without case). */
export const sameRepo = (
  a: { readonly owner: string; readonly name: string },
  b: { readonly owner: string; readonly name: string },
): boolean =>
  a.owner.toLowerCase() === b.owner.toLowerCase() && a.name.toLowerCase() === b.name.toLowerCase();

/** A token and the one repository it is used for. */
export interface StoredToken {
  readonly token: string;
  readonly target: RepoTarget;
  /** From GitHub's `github-authentication-token-expiration` header; `null` = no expiry or unknown. */
  readonly expiresAt: EpochMs | null;
}

/** Where a provider keeps its token. Implementations never log or export it. */
export interface TokenVault {
  load(): Promise<StoredToken | null>;
  /** Keeps the token; `remember: false` (or no safe storage) keeps it in memory only. Resolves `sessionOnly`. */
  save(token: StoredToken, remember: boolean): Promise<{ readonly sessionOnly: boolean }>;
  /** True while the kept token lives in memory only. */
  sessionOnly(): boolean;
  clear(): Promise<void>;
}

/** A vault that never persists: "don't remember on this device", or a platform without safe storage. */
export function createMemoryTokenVault(): TokenVault {
  let held: StoredToken | null = null;
  return {
    load: () => Promise.resolve(held),
    save: (token) => {
      held = token;
      return Promise.resolve({ sessionOnly: true });
    },
    sessionOnly: () => true,
    clear: () => {
      held = null;
      return Promise.resolve();
    },
  };
}

/** The subset of `fetch` the validation request needs (no DOM types in this package). */
export type PatFetch = (
  url: string,
  init: { readonly method: "GET"; readonly headers: Readonly<Record<string, string>> },
) => Promise<{
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

export const gitSyncFail = (
  code: GitSyncErrorCode,
  message: string,
  extra: { status?: number; retryAfterMs?: number } = {},
): GitSyncError => new GitSyncError(code, message, extra);

/** True for a rejection value shaped like `GitSyncErrorInfo` (an error object or a plain one from IPC). */
export function isGitSyncErrorShape(e: unknown): e is GitSyncErrorInfo {
  return (
    typeof e === "object" &&
    e !== null &&
    typeof (e as { code?: unknown }).code === "string" &&
    typeof (e as { message?: unknown }).message === "string"
  );
}

/** Parses `2027-01-31 00:00:00 UTC` (GitHub's expiration header). */
export function parseTokenExpiration(value: string | null): EpochMs | null {
  if (!value) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\s*(UTC|Z|[+-]\d{2}:?\d{2})?$/.exec(
    value.trim(),
  );
  if (!m) return null;
  const zone = m[7] === undefined || m[7] === "UTC" || m[7] === "Z" ? "Z" : m[7];
  const t = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${zone}`);
  return Number.isFinite(t) ? t : null;
}

function retryAfter(
  headers: { get(name: string): string | null },
  now: EpochMs,
): number | undefined {
  const after = Number(headers.get("retry-after"));
  if (Number.isFinite(after) && after > 0) return after * 1000;
  const reset = Number(headers.get("x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset > 0) return Math.max(0, reset * 1000 - now);
  return undefined;
}

/** Maps a failed GitHub answer to an error code (no body text is ever copied into the message). */
export function githubStatusError(
  status: number,
  headers: { get(name: string): string | null },
  now: EpochMs,
): GitSyncError {
  if (status === 401) return gitSyncFail("unauthorized", "GitHub refused the token", { status });
  if (status === 403 || status === 429) {
    const limited =
      status === 429 ||
      headers.get("x-ratelimit-remaining") === "0" ||
      headers.get("retry-after") !== null;
    if (limited) {
      const ms = retryAfter(headers, now);
      return gitSyncFail("rate-limited", "GitHub rate limit", {
        status,
        ...(ms === undefined ? {} : { retryAfterMs: ms }),
      });
    }
    return gitSyncFail("forbidden", "The token may not access this repository", { status });
  }
  if (status === 404)
    return gitSyncFail("not-found", "Repository not found, or the token cannot see it", {
      status,
    });
  if (status >= 500) return gitSyncFail("server", "GitHub is unavailable", { status });
  return gitSyncFail("invalid-response", "Unexpected answer from GitHub", { status });
}

const VISIBILITIES: readonly RepoVisibility[] = ["public", "private", "internal"];

/** `GET /repos/{owner}/{repo}` JSON reduced to `RepoInfo`; `null` when the shape is wrong. */
export function parseRepoInfo(body: unknown): RepoInfo | null {
  if (typeof body !== "object" || body === null) return null;
  const o = body as Record<string, unknown>;
  const owner = (o.owner as Record<string, unknown> | null | undefined)?.login;
  const perms = o.permissions as Record<string, unknown> | null | undefined;
  const visibility =
    typeof o.visibility === "string" && (VISIBILITIES as string[]).includes(o.visibility)
      ? (o.visibility as RepoVisibility)
      : typeof o.private === "boolean"
        ? o.private
          ? "private"
          : "public"
        : null;
  if (!isRepoOwner(owner) || !isRepoName(o.name) || visibility === null) return null;
  if (!isBranchName(o.default_branch)) return null;
  // An archived repository is read-only, whatever the token may do.
  return {
    owner,
    name: o.name,
    visibility,
    defaultBranch: o.default_branch,
    canPush: o.archived !== true && perms?.push === true,
  };
}

/**
 * The single request that checks a token: `GET https://api.github.com/repos/{owner}/{repo}`. Resolves the repo facts
 * and the token's expiry; rejects with `GitSyncErrorInfo`.
 */
export async function checkTokenForRepo(
  fetchFn: PatFetch,
  repo: { readonly owner: string; readonly name: string },
  token: string,
  now: () => EpochMs,
): Promise<{ readonly repo: RepoInfo; readonly expiresAt: EpochMs | null }> {
  if (!isRepoOwner(repo.owner) || !isRepoName(repo.name))
    throw gitSyncFail("not-found", "Not a GitHub repository name");
  const url = `${GITHUB_API_ORIGIN}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  let res: Awaited<ReturnType<PatFetch>>;
  try {
    res = await fetchFn(url, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
  } catch (e) {
    if (isGitSyncErrorShape(e)) throw gitSyncFail(e.code, maskGithubTokens(e.message));
    throw gitSyncFail("network", "Could not reach GitHub");
  }
  if (res.status !== 200) throw githubStatusError(res.status, res.headers, now());
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw gitSyncFail("invalid-response", "GitHub answered with something other than JSON");
  }
  const info = parseRepoInfo(body);
  if (info === null) throw gitSyncFail("invalid-response", "Unexpected repository description");
  return {
    repo: info,
    expiresAt: parseTokenExpiration(res.headers.get("github-authentication-token-expiration")),
  };
}

export interface PatConnectRequest {
  readonly owner: string;
  readonly name: string;
  /** Branch to sync; `null` = the repository's default branch. */
  readonly branch: string | null;
  /** As pasted; surrounding white space is ignored. */
  readonly token: string;
  /** `false`: "don't remember on this device" (memory only). */
  readonly remember: boolean;
}

export interface PatConnectResult {
  readonly status: AuthStatus;
  readonly target: RepoTarget;
  readonly repo: RepoInfo;
}

export interface PatProvider extends AuthProvider {
  readonly id: "pat";
  /** Checks the token with one request and keeps it only when GitHub accepted it for a repo it may push to. */
  connect(request: PatConnectRequest): Promise<PatConnectResult>;
  /** The repository the kept token is for, or `null` when signed out. */
  target(): Promise<RepoTarget | null>;
}

export interface PatProviderDeps {
  readonly vault: TokenVault;
  /** The validation request with a candidate token (normally `checkTokenForRepo` over a pinned fetch). */
  readonly check: (
    repo: { readonly owner: string; readonly name: string },
    token: string,
  ) => Promise<{ readonly repo: RepoInfo; readonly expiresAt: EpochMs | null }>;
  readonly now: () => EpochMs;
}

const SIGNED_OUT: AuthStatus = {
  state: "signed-out",
  login: null,
  expiresAt: null,
  sessionOnly: false,
};

export function createPatProvider(deps: PatProviderDeps): PatProvider {
  const { vault, now } = deps;
  const statusOf = (t: StoredToken | null): AuthStatus =>
    t === null
      ? SIGNED_OUT
      : {
          state: t.expiresAt !== null && t.expiresAt <= now() ? "expired" : "signed-in",
          login: null,
          expiresAt: t.expiresAt,
          sessionOnly: vault.sessionOnly(),
        };
  return {
    id: "pat",
    async status() {
      return statusOf(await vault.load());
    },
    async target() {
      return (await vault.load())?.target ?? null;
    },
    async getToken() {
      const t = await vault.load();
      if (t === null) throw gitSyncFail("signed-out", "Not connected to GitHub");
      if (t.expiresAt !== null && t.expiresAt <= now())
        throw gitSyncFail("unauthorized", "The access token has expired");
      return t.token;
    },
    async connect(req) {
      const token = normalizePat(req.token);
      if (token === null)
        throw gitSyncFail("unauthorized", "This is not a GitHub personal access token");
      if (!isRepoOwner(req.owner) || !isRepoName(req.name))
        throw gitSyncFail("not-found", "Not a GitHub repository name");
      if (req.branch !== null && !isBranchName(req.branch))
        throw gitSyncFail("not-found", "Not a branch name");
      const { repo, expiresAt } = await deps.check({ owner: req.owner, name: req.name }, token);
      if (!sameRepo(repo, req))
        throw gitSyncFail("not-found", "GitHub answered for another repository");
      if (!repo.canPush)
        throw gitSyncFail(
          "forbidden",
          "The token cannot write to this repository (Contents: read and write is needed)",
        );
      const target: RepoTarget = {
        owner: repo.owner,
        name: repo.name,
        branch: req.branch ?? repo.defaultBranch,
      };
      const stored: StoredToken = { token, target, expiresAt };
      await vault.save(stored, req.remember);
      return { status: statusOf(stored), target, repo };
    },
    async signOut() {
      await vault.clear();
    },
  };
}
