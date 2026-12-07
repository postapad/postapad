// The only HTTP path from main to GitHub. Whatever builds the request (the PAT check, the repo transport), this fetch
// refuses every URL that is not `https://api.github.com/repos/{pinned owner}/{pinned repo}` or one of the Git Data
// routes below it with the allowed method, refuses another branch than the pinned one, drops every caller header but
// a short allowlist, adds the token itself and never follows a redirect (docs/DESKTOP.md section 13).

export interface PinnedTarget {
  readonly owner: string;
  readonly name: string;
  /** `null` while connecting (the branch is not known before the repository is read). */
  readonly branch: string | null;
}

/** What the transport may pass in; everything else in `init` is ignored. */
export interface PinnedInit {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly signal?: AbortSignal;
}

export type BaseFetch = (url: string, init: RequestInit) => Promise<Response>;
export type PinnedFetch = (url: string, init?: PinnedInit) => Promise<Response>;

/** Thrown for a request the fence refuses; it never reaches the network. */
export class GithubFenceError extends Error {
  readonly code = "blocked";
  constructor(readonly rule: string) {
    super(`GitHub request refused (${rule})`);
    this.name = "GithubFenceError";
  }
}

export const GITHUB_API_HOST = "api.github.com";
/** Largest request body main sends (GitHub refuses blobs over 100 MiB). */
export const MAX_REQUEST_BODY = 128 * 1024 * 1024;
/** Hard cap per request, whatever signal the caller passes. */
export const HARD_TIMEOUT_MS = 5 * 60 * 1000;

const SHA = "[0-9a-f]{40}(?:[0-9a-f]{24})?";
/** Routes below `/repos/{owner}/{repo}`, as `METHOD rest` patterns. `{branch}` is the pinned branch. */
const ROUTES: readonly { method: string; rest: RegExp; branch?: boolean }[] = [
  { method: "GET", rest: /^$/ },
  { method: "GET", rest: /^\/git\/ref\/heads\/(.+)$/, branch: true },
  { method: "GET", rest: /^\/git\/refs\/heads\/(.+)$/, branch: true },
  { method: "GET", rest: /^\/branches\/(.+)$/, branch: true },
  { method: "PATCH", rest: /^\/git\/refs\/heads\/(.+)$/, branch: true },
  { method: "POST", rest: /^\/git\/refs$/ },
  { method: "GET", rest: new RegExp(`^/git/commits/${SHA}$`) },
  { method: "POST", rest: /^\/git\/commits$/ },
  { method: "GET", rest: new RegExp(`^/compare/${SHA}\\.\\.\\.${SHA}$`) },
  { method: "GET", rest: new RegExp(`^/git/trees/${SHA}$`) },
  { method: "POST", rest: /^\/git\/trees$/ },
  { method: "GET", rest: new RegExp(`^/git/blobs/${SHA}$`) },
  { method: "POST", rest: /^\/git\/blobs$/ },
  { method: "GET", rest: /^\/commits$/ },
  // Only the transport's first-commit bootstrap of an empty repository (empty `.gitkeep`); no other contents path.
  { method: "PUT", rest: /^\/contents\/\.gitkeep$/ },
];

const GRAPHQL_PATH = "/graphql";
/** At most this many blobs per GraphQL request (the transport sends 100). */
const GRAPHQL_MAX_BLOBS = 200;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A GraphQL body is allowed only when it is exactly `{"query": "<text>"}` and the text is the transport's batched
 * blob read of the pinned repository: `query{repository(owner:"O",name:"N"){bK:object(oid:"<sha>"){...on Blob{isBinary
 * isTruncated text}} ...}}`. Nothing else (no mutation, no other repository, no other field) passes.
 */
export function checkGraphqlBody(target: PinnedTarget, body: unknown): void {
  let parsed: unknown = null;
  try {
    if (typeof body === "string") parsed = JSON.parse(body);
  } catch {
    parsed = null;
  }
  const keys = typeof parsed === "object" && parsed !== null ? Object.keys(parsed) : [];
  const query = (parsed as { query?: unknown } | null)?.query;
  if (keys.length !== 1 || keys[0] !== "query" || typeof query !== "string")
    throw new GithubFenceError("graphql");
  const one = `b\\d{1,3}:object\\(oid:"${SHA}"\\)\\{\\.\\.\\.on Blob\\{isBinary isTruncated text\\}\\}`;
  const re = new RegExp(
    `^query\\{repository\\(owner:"${escapeRe(target.owner)}",name:"${escapeRe(target.name)}"\\)\\{(?:${one})(?: ${one})*\\}\\}$`,
  );
  if (!re.test(query) || query.split("object(").length - 1 > GRAPHQL_MAX_BLOBS)
    throw new GithubFenceError("graphql");
}

/** Query keys per route kind; any other key is refused. */
const QUERY_KEYS: Readonly<Record<string, readonly string[]>> = {
  trees: ["recursive"],
  commits: ["path", "sha", "per_page", "page"],
  compare: ["per_page"],
};

const HEADER_ALLOW = new Set(["accept", "content-type", "x-github-api-version"]);
const ACCEPT_ALLOW = new Set([
  "application/vnd.github+json",
  "application/vnd.github.raw",
  "application/vnd.github.raw+json",
  "application/json",
]);

function decodeSegment(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

/** Checks one request against the pinned repository; returns the method and URL to send, or throws. */
export function checkGithubRequest(
  target: PinnedTarget,
  rawUrl: string,
  method: string,
): { method: string; url: string } {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new GithubFenceError("url");
  }
  if (url.protocol !== "https:" || url.hostname !== GITHUB_API_HOST || url.port !== "")
    throw new GithubFenceError("origin");
  if (url.username !== "" || url.password !== "" || url.hash !== "")
    throw new GithubFenceError("url");
  if (url.pathname === GRAPHQL_PATH) {
    // The one non-repository route: the batched blob read of the transport (its body is checked by `checkGraphqlBody`).
    if (method.toUpperCase() !== "POST" || url.search !== "") throw new GithubFenceError("route");
    return { method: "POST", url: url.toString() };
  }
  const segments = url.pathname.split("/");
  // ["", "repos", owner, name, ...rest]
  if (segments[1] !== "repos" || segments.length < 4) throw new GithubFenceError("path");
  const owner = decodeSegment(segments[2] ?? "");
  const name = decodeSegment(segments[3] ?? "");
  if (
    owner === null ||
    name === null ||
    owner.toLowerCase() !== target.owner.toLowerCase() ||
    name.toLowerCase() !== target.name.toLowerCase()
  )
    throw new GithubFenceError("repo");
  const rest = `/${segments.slice(4).join("/")}`.replace(/^\/$/, "");
  const m = method.toUpperCase();
  const route = ROUTES.find((r) => r.method === m && r.rest.test(rest));
  if (!route) throw new GithubFenceError("route");
  if (route.branch) {
    const raw = route.rest.exec(rest)?.[1] ?? "";
    const branch = raw.split("/").map(decodeSegment);
    if (target.branch === null || branch.includes(null) || branch.join("/") !== target.branch)
      throw new GithubFenceError("branch");
  }
  const kind = rest.startsWith("/git/trees/")
    ? "trees"
    : rest === "/commits"
      ? "commits"
      : rest.startsWith("/compare/")
        ? "compare"
        : "";
  const allowed = QUERY_KEYS[kind] ?? [];
  for (const [key, value] of url.searchParams) {
    if (!allowed.includes(key) || value.length > 1024) throw new GithubFenceError("query");
    if (
      kind === "commits" &&
      key === "sha" &&
      value !== target.branch &&
      !new RegExp(`^${SHA}$`).test(value)
    )
      throw new GithubFenceError("branch");
  }
  return { method: m, url: url.toString() };
}

export interface PinnedFetchDeps {
  readonly fetch: BaseFetch;
  readonly target: PinnedTarget;
  readonly token: () => Promise<string>;
}

/** A fetch bound to one repository and one token. */
export function createPinnedFetch(deps: PinnedFetchDeps): PinnedFetch {
  return async (rawUrl, init = {}) => {
    const { method, url } = checkGithubRequest(deps.target, rawUrl, init.method ?? "GET");
    const body = init.body;
    if (new URL(url).pathname === GRAPHQL_PATH) checkGraphqlBody(deps.target, body);
    if (body !== undefined) {
      if (method === "GET") throw new GithubFenceError("body");
      const size = typeof body === "string" ? Buffer.byteLength(body, "utf8") : body.byteLength;
      if (size > MAX_REQUEST_BODY) throw new GithubFenceError("size");
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) {
      const key = k.toLowerCase();
      if (!HEADER_ALLOW.has(key) || typeof v !== "string" || /[\r\n]/.test(v)) continue;
      if (key === "accept" && !ACCEPT_ALLOW.has(v)) continue;
      if (key === "content-type" && v !== "application/json") continue;
      headers[key] = v;
    }
    headers.accept ??= "application/vnd.github+json";
    headers["x-github-api-version"] ??= "2022-11-28";
    headers.authorization = `Bearer ${await deps.token()}`;
    const signals = [AbortSignal.timeout(HARD_TIMEOUT_MS)];
    if (init.signal) signals.push(init.signal);
    return deps.fetch(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      redirect: "manual",
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.any(signals),
    });
  };
}
