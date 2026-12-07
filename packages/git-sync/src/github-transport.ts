// GitHub REST implementation of `RepoTransport` (docs/GIT-SYNC.md section 6.1). It talks through an
// injected fetch-like function, so the same logic runs in the web renderer (window.fetch) and in Electron
// main (its own fetch). Timers are injected too: nothing here orders work by time.

import type { AuthProvider } from "./auth";
import { base64ToBytes, bytesToBase64, hash53, utf8Length } from "./base64";
import { GitSyncError } from "./errors";
import { GRAPHQL_PATH, readBlobsGraphql } from "./github-graphql";
import type {
  CommitInfo,
  CommitRelation,
  CreateCommitRequest,
  CreateTreeRequest,
  GitFileMode,
  GitSha,
  PathHistoryPage,
  RemoteTree,
  RepoInfo,
  RepoTarget,
  RepoTransport,
  RepoVisibility,
  TreeChange,
  TreeEntry,
  UpdateRefRequest,
  UpdateRefResult,
} from "./transport";

export interface FetchInitLike {
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
  /** An AbortSignal, when the runtime provides one (see `RequestTimeout`). */
  readonly signal?: unknown;
}

export interface FetchResponseLike {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}

/** The part of `fetch` the transport uses. */
export type FetchLike = (url: string, init: FetchInitLike) => Promise<FetchResponseLike>;

/** One armed request timeout. `expired` resolves when the time is up (the runtime also aborts `signal`). */
export interface RequestTimeout {
  readonly signal?: unknown;
  readonly expired: Promise<void>;
  cancel(): void;
}

/** Where an interrupted chunked tree upload keeps its progress, so a rerun continues. */
export interface ResumeStore {
  get(key: string): { readonly done: number; readonly tree: GitSha } | undefined;
  set(key: string, value: { readonly done: number; readonly tree: GitSha }): void;
  delete(key: string): void;
}

export interface GitHubTransportDeps {
  readonly repo: RepoTarget;
  readonly auth: AuthProvider;
  readonly fetch: FetchLike;
  /** Waits `ms` (backoff). Tests resolve at once. */
  readonly sleep: (ms: number) => Promise<void>;
  readonly startTimeout: (ms: number) => RequestTimeout;
  /** Epoch ms; used to turn `x-ratelimit-reset` / HTTP-date `Retry-After` into a wait. Default `Date.now`. */
  readonly now?: () => number;
  /** Default `https://api.github.com`. */
  readonly baseUrl?: string;
  readonly resume?: ResumeStore;
  readonly limits?: Partial<GitHubTransportLimits>;
}

export interface GitHubTransportLimits {
  /** Per-request timeout. */
  readonly timeoutMs: number;
  /** Attempts per call, the first included. */
  readonly maxAttempts: number;
  readonly backoffBaseMs: number;
  readonly backoffMaxMs: number;
  /** A rate-limit wait longer than this is not waited for: the call fails with `rate-limited`. */
  readonly maxRateLimitWaitMs: number;
  /** Tree request split (docs/GIT-SYNC.md section 5.5). */
  readonly chunkFiles: number;
  readonly chunkBytes: number;
  readonly historyPageSize: number;
}

export const DEFAULT_GITHUB_LIMITS: GitHubTransportLimits = {
  timeoutMs: 30_000,
  maxAttempts: 4,
  backoffBaseMs: 1000,
  backoffMaxMs: 30_000,
  maxRateLimitWaitMs: 60_000,
  chunkFiles: 500,
  chunkBytes: 5 * 1024 * 1024,
  historyPageSize: 30,
};

/** Secondary rate limits without a `Retry-After`: GitHub asks for at least a minute. */
const SECONDARY_DEFAULT_WAIT_MS = 60_000;

function isFenceRefusal(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const o = e as { name?: unknown; code?: unknown };
  return o.name === "GithubFenceError" || o.code === "blocked";
}

export function createMemoryResumeStore(): ResumeStore {
  const map = new Map<string, { readonly done: number; readonly tree: GitSha }>();
  return {
    get: (k) => map.get(k),
    set: (k, v) => void map.set(k, v),
    delete: (k) => void map.delete(k),
  };
}

// Reason: a recursive Record alias does not resolve; the index signature is the only way to type parsed JSON.
/* eslint-disable @typescript-eslint/consistent-indexed-object-style, @typescript-eslint/consistent-type-definitions */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = { [key: string]: Json };
/* eslint-enable @typescript-eslint/consistent-indexed-object-style, @typescript-eslint/consistent-type-definitions */
type Retry = "read" | "idempotent" | "none";

interface Raw {
  readonly status: number;
  readonly text: string;
  readonly headers: FetchResponseLike["headers"];
}

const MODES: readonly string[] = ["100644", "100755", "120000", "160000", "040000"];

export class GitHubTransport implements RepoTransport {
  private readonly limits: GitHubTransportLimits;
  private readonly resume: ResumeStore;
  private readonly base: string;
  private readonly repoPath: string;

  constructor(private readonly deps: GitHubTransportDeps) {
    this.limits = { ...DEFAULT_GITHUB_LIMITS, ...deps.limits };
    this.resume = deps.resume ?? createMemoryResumeStore();
    this.base = (deps.baseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.repoPath = `/repos/${encodeURIComponent(deps.repo.owner)}/${encodeURIComponent(deps.repo.name)}`;
  }

  async getRepo(): Promise<RepoInfo> {
    const o = asObj(await this.json("read", "GET", ""), "repo");
    const owner = asObj(o.owner, "repo owner");
    const perms = o.permissions;
    const visibilityRaw = o.visibility;
    const visibility: RepoVisibility =
      visibilityRaw === "public" || visibilityRaw === "private" || visibilityRaw === "internal"
        ? visibilityRaw
        : o.private === true
          ? "private"
          : "public";
    return {
      owner: asStr(owner.login, "repo owner"),
      name: asStr(o.name, "repo name"),
      visibility,
      defaultBranch: asStr(o.default_branch, "default branch"),
      canPush:
        o.archived !== true &&
        typeof perms === "object" &&
        perms !== null &&
        !Array.isArray(perms) &&
        perms.push === true,
    };
  }

  async getHead(branch: string): Promise<GitSha | null> {
    const raw = await this.request(
      "read",
      "GET",
      `/git/ref/heads/${encodePath(branch)}`,
      undefined,
      [404, 409],
    );
    if (raw.status === 404 || raw.status === 409) return null; // 409: the repository has no commits yet
    return asSha(asObj(asObj(parse(raw), "ref").object, "ref object").sha);
  }

  async getCommit(sha: GitSha): Promise<CommitInfo> {
    return parseCommit(await this.json("read", "GET", `/git/commits/${enc(sha)}`));
  }

  async compareCommits(base: GitSha, head: GitSha): Promise<CommitRelation> {
    // per_page=1 keeps the answer small; the status does not depend on it. 404/422: GitHub does not know the base
    // (rewritten away), which is "not a descendant", not a failure.
    const raw = await this.request(
      "read",
      "GET",
      `/compare/${enc(base)}...${enc(head)}?per_page=1`,
      undefined,
      [404, 422],
    );
    if (raw.status === 404 || raw.status === 422) return "diverged";
    const status = asObj(parse(raw), "compare").status;
    if (
      status === "ahead" ||
      status === "identical" ||
      status === "behind" ||
      status === "diverged"
    )
      return status;
    throw invalid("compare");
  }

  async getTree(sha: GitSha): Promise<RemoteTree> {
    const o = asObj(await this.json("read", "GET", `/git/trees/${enc(sha)}?recursive=1`), "tree");
    if (o.truncated === true)
      throw new GitSyncError("invalid-response", "Tree listing was truncated");
    const list = o.tree;
    if (!Array.isArray(list)) throw invalid("tree");
    const entries: TreeEntry[] = [];
    for (const item of list) {
      const e = asObj(item, "tree entry");
      if (e.type === "tree") continue;
      const type = e.type;
      const mode = e.mode;
      if (
        (type !== "blob" && type !== "commit") ||
        typeof mode !== "string" ||
        !MODES.includes(mode)
      ) {
        throw invalid("tree entry");
      }
      const size = e.size;
      entries.push({
        path: asStr(e.path, "tree entry path"),
        mode: mode as GitFileMode,
        type,
        sha: asSha(e.sha),
        ...(typeof size === "number" ? { size } : {}),
      });
    }
    return { sha: asSha(o.sha), entries };
  }

  async getBlob(sha: GitSha): Promise<Uint8Array> {
    const o = asObj(await this.json("read", "GET", `/git/blobs/${enc(sha)}`), "blob");
    if (o.encoding !== "base64") throw invalid("blob encoding");
    const bytes = base64ToBytes(asStr(o.content, "blob content"));
    if (bytes === null) throw invalid("blob content");
    return bytes;
  }

  /** Batched read through GraphQL (`github-graphql.ts`); a blob GraphQL cannot give exactly comes from REST. */
  getBlobs(shas: readonly GitSha[], check?: () => void): Promise<ReadonlyMap<GitSha, Uint8Array>> {
    return readBlobsGraphql(
      shas,
      {
        owner: this.deps.repo.owner,
        name: this.deps.repo.name,
        post: (body) => this.json("read", "POST", GRAPHQL_PATH, body),
        getBlob: (sha) => this.getBlob(sha),
      },
      check,
    );
  }

  async createBlob(bytes: Uint8Array): Promise<GitSha> {
    const o = asObj(
      await this.postGit("/git/blobs", { content: bytesToBase64(bytes), encoding: "base64" }),
      "blob",
    );
    return asSha(o.sha);
  }

  async createTree(request: CreateTreeRequest): Promise<GitSha> {
    const chunks = this.chunk(request.changes);
    if (chunks.length === 0) {
      if (request.baseTree !== null) return request.baseTree;
      chunks.push([]);
    }
    const key = `tree:${String(hash53(JSON.stringify(request)))}:${String(chunks.length)}`;
    const saved = this.resume.get(key);
    let done = saved && saved.done <= chunks.length ? saved.done : 0;
    let tree: GitSha | null = saved && done > 0 ? saved.tree : request.baseTree;
    for (; done < chunks.length; done++) {
      tree = await this.postTree(tree, chunks[done]!);
      this.resume.set(key, { done: done + 1, tree });
    }
    this.resume.delete(key);
    return tree!;
  }

  async createCommit(request: CreateCommitRequest): Promise<GitSha> {
    const o = asObj(
      await this.json("idempotent", "POST", "/git/commits", {
        message: request.message,
        tree: request.tree,
        parents: request.parents,
      }),
      "commit",
    );
    return asSha(o.sha);
  }

  async updateRef(request: UpdateRefRequest): Promise<UpdateRefResult> {
    if (request.expected === null) {
      const raw = await this.request(
        "none",
        "POST",
        "/git/refs",
        { ref: `refs/heads/${request.branch}`, sha: request.sha },
        [422],
      );
      return raw.status === 422 ? { ok: false, reason: "remote-moved" } : { ok: true };
    }
    // PATCH with force:false is a fast-forward check, and repeating it after an unseen success is a no-op.
    const raw = await this.request(
      "idempotent",
      "PATCH",
      `/git/refs/heads/${encodePath(request.branch)}`,
      { sha: request.sha, force: false },
      [422],
    );
    return raw.status === 422 ? { ok: false, reason: "remote-moved" } : { ok: true };
  }

  async listPathHistory(
    branch: string,
    path: string,
    cursor?: string | null,
  ): Promise<PathHistoryPage> {
    const page = cursor ? Number.parseInt(cursor, 10) : 1;
    if (!Number.isInteger(page) || page < 1) throw invalid("history cursor");
    const per = this.limits.historyPageSize;
    const q = `sha=${enc(branch)}&path=${enc(path)}&per_page=${String(per)}&page=${String(page)}`;
    const list = await this.json("read", "GET", `/commits?${q}`);
    if (!Array.isArray(list)) throw invalid("history");
    const commits = list.map((item) => parseCommit(item));
    return { commits, next: commits.length >= per ? String(page + 1) : null };
  }

  // ---- internals ----

  private postTree(baseTree: GitSha | null, changes: readonly TreeChange[]): Promise<GitSha> {
    const tree = changes.map((c) => {
      if ("delete" in c) return { path: c.path, mode: "100644", type: "blob", sha: null };
      if ("text" in c) return { path: c.path, mode: c.mode, type: "blob", content: c.text };
      return {
        path: c.path,
        mode: c.mode,
        type: c.mode === "040000" ? "tree" : "blob",
        sha: c.sha,
      };
    });
    return this.postGit("/git/trees", {
      ...(baseTree === null ? {} : { base_tree: baseTree }),
      tree,
    }).then((o) => asSha(asObj(o, "tree").sha));
  }

  /**
   * POST to a git-data endpoint. A repository without any commit answers 409 "Git Repository is empty" to blob and
   * tree creation (verified against github.com); one commit made through the contents API makes the git-data API
   * usable, so that is made once and the call repeated. The marker file is an empty `.gitkeep`, which the engine
   * leaves untouched.
   */
  private async postGit(path: string, body: object): Promise<Json> {
    const raw = await this.request("idempotent", "POST", path, body, [409]);
    if (raw.status !== 409) return parse(raw);
    if (!/repository is empty/i.test(raw.text)) throw this.mapStatus(raw);
    await this.request(
      "none",
      "PUT",
      "/contents/.gitkeep",
      { message: "Initialize repository", content: "" },
      [409, 422],
    );
    // 409/422: someone created the file (and so the first commit) in the meantime; either way the repo is no longer empty.
    return this.json("idempotent", "POST", path, body);
  }

  private chunk(changes: readonly TreeChange[]): TreeChange[][] {
    const out: TreeChange[][] = [];
    let cur: TreeChange[] = [];
    let bytes = 0;
    for (const c of changes) {
      const size = utf8Length(c.path) + ("text" in c ? utf8Length(c.text) : 0);
      if (
        cur.length > 0 &&
        (cur.length >= this.limits.chunkFiles || bytes + size > this.limits.chunkBytes)
      ) {
        out.push(cur);
        cur = [];
        bytes = 0;
      }
      cur.push(c);
      bytes += size;
    }
    if (cur.length > 0) out.push(cur);
    return out;
  }

  private async json(retry: Retry, method: string, path: string, body?: object): Promise<Json> {
    return parse(await this.request(retry, method, path, body, []));
  }

  /** Sends one call with retries. Statuses in `accept` are returned instead of mapped to errors. */
  private async request(
    retry: Retry,
    method: string,
    path: string,
    body: object | undefined,
    accept: readonly number[],
  ): Promise<Raw> {
    const { maxAttempts } = this.limits;
    for (let attempt = 1; ; attempt++) {
      let failure: GitSyncError;
      try {
        const raw = await this.once(method, path, body);
        if ((raw.status >= 200 && raw.status < 300) || accept.includes(raw.status)) return raw;
        failure = this.mapStatus(raw);
      } catch (e) {
        if (!(e instanceof GitSyncError)) throw e;
        failure = e;
      }
      const wait = this.retryWait(failure, retry, attempt);
      if (wait === null || attempt >= maxAttempts) throw failure;
      await this.deps.sleep(wait);
    }
  }

  /** Milliseconds to wait before the next attempt, or `null` when this failure is final. */
  private retryWait(e: GitSyncError, retry: Retry, attempt: number): number | null {
    const backoff = Math.min(
      this.limits.backoffBaseMs * 2 ** (attempt - 1),
      this.limits.backoffMaxMs,
    );
    switch (e.code) {
      case "rate-limited": {
        // The request was refused, so repeating it is safe for every operation.
        const wait = Math.max(e.retryAfterMs ?? 0, backoff);
        return wait > this.limits.maxRateLimitWaitMs ? null : wait;
      }
      case "server":
      case "network":
        return retry === "none" ? null : backoff;
      case "timeout":
        // The outcome of a write is unknown; only reads repeat (the engine re-reads before a write retry).
        return retry === "read" ? backoff : null;
      default:
        return null;
    }
  }

  private async once(method: string, path: string, body: object | undefined): Promise<Raw> {
    const token = await this.deps.auth.getToken();
    const timeout = this.deps.startTimeout(this.limits.timeoutMs);
    const expired = timeout.expired.then((): typeof EXPIRED => EXPIRED);
    try {
      const call = this.deps.fetch(
        path === GRAPHQL_PATH ? `${this.base}${path}` : `${this.base}${this.repoPath}${path}`,
        {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          ...(timeout.signal === undefined ? {} : { signal: timeout.signal }),
        },
      );
      call.catch(() => undefined); // a late failure after the timeout must not surface
      const res = await Promise.race([call, expired]).catch((e: unknown) => {
        // A request the main-process fence refused never reached the network: repeating it cannot help.
        if (isFenceRefusal(e))
          throw new GitSyncError("blocked", "The request was refused by the app");
        throw new GitSyncError("network", "Network request failed"); // never echo the runtime's message
      });
      if (res === EXPIRED) throw timeoutError();
      const text = await Promise.race([res.text(), expired]).catch(() => {
        throw new GitSyncError("network", "Network request failed");
      });
      if (text === EXPIRED) throw timeoutError();
      return { status: res.status, text, headers: res.headers };
    } finally {
      timeout.cancel();
    }
  }

  private mapStatus(raw: Raw): GitSyncError {
    const { status } = raw;
    const extra = { status };
    if (status === 401)
      return new GitSyncError("unauthorized", "GitHub rejected the token (401)", extra);
    if (status === 403 || status === 429) {
      const limited = this.rateLimitWait(raw);
      if (limited !== null) {
        return new GitSyncError("rate-limited", `GitHub rate limit (${String(status)})`, {
          ...extra,
          retryAfterMs: limited,
        });
      }
      return new GitSyncError("forbidden", "GitHub denied the request (403)", extra);
    }
    if (status === 404)
      return new GitSyncError(
        "not-found",
        "GitHub found no such repository or object (404)",
        extra,
      );
    if (status === 413)
      return new GitSyncError("too-large", "The request is too large for GitHub (413)", extra);
    if (status >= 500)
      return new GitSyncError("server", `GitHub server error (${String(status)})`, extra);
    return new GitSyncError(
      "invalid-response",
      `Unexpected GitHub answer (${String(status)})`,
      extra,
    );
  }

  /** Wait in ms when the answer is a rate limit, else `null`. */
  private rateLimitWait(raw: Raw): number | null {
    const now = (this.deps.now ?? Date.now)();
    const retryAfter = raw.headers.get("retry-after");
    if (retryAfter !== null) {
      const secs = Number(retryAfter);
      if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
      const at = Date.parse(retryAfter);
      if (!Number.isNaN(at)) return Math.max(0, at - now);
    }
    const remaining = raw.headers.get("x-ratelimit-remaining");
    const reset = raw.headers.get("x-ratelimit-reset");
    if (remaining === "0" && reset !== null && Number.isFinite(Number(reset))) {
      return Math.max(0, Number(reset) * 1000 - now);
    }
    if (raw.status === 429 || /rate limit/i.test(raw.text)) return SECONDARY_DEFAULT_WAIT_MS;
    return null;
  }
}

const EXPIRED = Symbol("expired");

function timeoutError(): GitSyncError {
  return new GitSyncError("timeout", "GitHub did not answer in time");
}

function enc(s: string): string {
  return encodeURIComponent(s);
}

function encodePath(s: string): string {
  return s.split("/").map(enc).join("/");
}

function invalid(what: string): GitSyncError {
  return new GitSyncError("invalid-response", `Unexpected GitHub answer: bad ${what}`);
}

function parse(raw: Raw): Json {
  try {
    return JSON.parse(raw.text) as Json;
  } catch {
    throw invalid("JSON");
  }
}

function asObj(v: Json | undefined, what: string): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw invalid(what);
  return v;
}

function asStr(v: Json | undefined, what: string): string {
  if (typeof v !== "string") throw invalid(what);
  return v;
}

function asSha(v: Json | undefined): GitSha {
  if (typeof v !== "string" || !/^[0-9a-f]{40}$/.test(v)) throw invalid("sha");
  return v;
}

function parseCommit(v: Json): CommitInfo {
  const o = asObj(v, "commit");
  // `git/commits/{sha}` has the data at the top level; `GET /commits` nests it under `commit`.
  const inner = typeof o.commit === "object" && o.commit !== null ? asObj(o.commit, "commit") : o;
  const parents = o.parents ?? inner.parents;
  if (!Array.isArray(parents)) throw invalid("commit parents");
  const author = asObj(inner.author, "commit author");
  return {
    sha: asSha(o.sha),
    tree: asSha(asObj(inner.tree, "commit tree").sha),
    parents: parents.map((p) => asSha(asObj(p, "commit parent").sha)),
    message: asStr(inner.message, "commit message"),
    authorDate: asStr(author.date, "commit date"),
  };
}

/** Timeout and abort wiring from the runtime's globals (web, Electron main). Pass as `startTimeout`. */
export function runtimeTimeout(ms: number): RequestTimeout {
  const g = globalThis as unknown as {
    AbortController: new () => { signal: unknown; abort(): void };
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(id: unknown): void;
  };
  const controller = new g.AbortController();
  let id: unknown;
  const expired = new Promise<void>((resolve) => {
    id = g.setTimeout(() => {
      controller.abort();
      resolve();
    }, ms);
  });
  return { signal: controller.signal, expired, cancel: () => g.clearTimeout(id) };
}
