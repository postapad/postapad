// In-memory fake of the GitHub REST endpoints the git sync transport uses. `fetch` is a fetch-like
// handler: unit tests pass it to `GitHubTransport`; a Playwright harness can route page requests to it.
// Object ids are deterministic 40-hex digests of the content (not real git hashes).
import { createHash } from "node:crypto";
import { base64ToBytes, bytesToBase64, hash53 } from "../../src/base64";
import type { FetchInitLike, FetchLike, FetchResponseLike } from "../../src/github-transport";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
interface TreeItem {
  path: string;
  mode: string;
  sha?: string | null;
  content?: string;
}
interface Body {
  content?: string;
  tree?: string | TreeItem[];
  base_tree?: string;
  parents?: string[];
  message?: string;
  ref?: string;
  sha?: string;
  force?: boolean;
}

export interface FakeEntry {
  readonly mode: string;
  readonly type: "blob" | "commit";
  readonly sha: string;
}
interface FakeCommit {
  readonly sha: string;
  readonly tree: string;
  readonly parents: string[];
  readonly message: string;
  readonly date: string;
}
export interface FakeRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}

/** A canned answer for the next matching request. */
export interface FakeFault {
  /** Substring of `METHOD path`, e.g. `POST /git/trees`. */
  readonly match: string;
  /** How many matching requests it fails (default 1). */
  times?: number;
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body?: Json;
  /** Never answers (the request times out). */
  readonly hang?: boolean;
  /** The fetch itself rejects (connection reset). */
  readonly networkError?: boolean;
}

export interface FakeGitHubOptions {
  readonly owner?: string;
  readonly name?: string;
  readonly token?: string;
  readonly branch?: string;
  readonly visibility?: "public" | "private" | "internal";
  readonly canPush?: boolean;
  readonly archived?: boolean;
  /** Blob ids are real git ids (SHA-1 of `blob <size>\0` + bytes), as the app's own hasher computes them. */
  readonly gitBlobIds?: boolean;
  /** Entries per tree listing before `truncated: true`. */
  readonly treeLimit?: number;
  /** `false`: `POST /graphql` is not answered (404), as on a host without GraphQL. Default on. */
  readonly graphql?: boolean;
}

/** The blob id the fake gives these bytes (a `GitHasher` for tests: the fake does not use real git ids). */
export const fakeHasher = {
  blobSha: (bytes: Uint8Array): Promise<string> =>
    Promise.resolve(digest(`blob:${bytesToBase64(bytes)}`)),
};

const enc = new TextEncoder();
const dec = new TextDecoder();

function digest(text: string): string {
  let out = "";
  for (let i = 0; i < 5; i++)
    out += hash53(text, i + 1)
      .toString(16)
      .padStart(14, "0")
      .slice(-8);
  return out;
}

export class FakeGitHub {
  readonly owner: string;
  readonly name: string;
  readonly token: string;
  readonly requests: FakeRequest[] = [];
  readonly faults: FakeFault[] = [];
  private readonly blobs = new Map<string, Uint8Array>();
  private readonly trees = new Map<string, Map<string, FakeEntry>>();
  private readonly commits = new Map<string, FakeCommit>();
  private readonly refs = new Map<string, string>();
  private clock = 0;

  constructor(private readonly options: FakeGitHubOptions = {}) {
    this.owner = options.owner ?? "alice";
    this.name = options.name ?? "notes";
    this.token = options.token ?? "ghp_faketoken";
  }

  readonly fetch: FetchLike = (url, init) => this.handle(url, init);

  // ---- test setup and inspection ----

  /** Puts a commit with exactly these files on the branch (a "remote push" by someone else). */
  seed(files: Record<string, string | Uint8Array>, branch = this.options.branch ?? "main"): string {
    const parent = this.refs.get(branch);
    const tree = this.storeTree(
      new Map(
        Object.entries(files).map(([p, text]): [string, FakeEntry] => [
          p,
          {
            mode: "100644",
            type: "blob",
            sha: this.storeBlob(typeof text === "string" ? enc.encode(text) : text),
          },
        ]),
      ),
    );
    const sha = this.storeCommit(tree, parent ? [parent] : [], "seed");
    this.refs.set(branch, sha);
    return sha;
  }

  /** Removes the branch (renamed or deleted on GitHub). */
  deleteBranch(branch = this.options.branch ?? "main"): void {
    this.refs.delete(branch);
  }

  /** Points the branch at a new root commit with these files (a force push of unrelated history). */
  seedOrphan(
    files: Record<string, string | Uint8Array>,
    branch = this.options.branch ?? "main",
  ): string {
    this.refs.delete(branch);
    return this.seed(files, branch);
  }

  head(branch = this.options.branch ?? "main"): string | null {
    return this.refs.get(branch) ?? null;
  }

  /** Text files at the branch head (binary blobs are decoded as UTF-8). */
  files(branch = this.options.branch ?? "main"): Record<string, string> {
    const head = this.refs.get(branch);
    const out: Record<string, string> = {};
    if (!head) return out;
    for (const [p, e] of this.trees.get(this.commits.get(head)!.tree)!) {
      out[p] = dec.decode(this.blobs.get(e.sha));
    }
    return out;
  }

  count(match: string): number {
    const prefix = `/repos/${this.owner}/${this.name}`;
    return this.requests.filter((r) =>
      `${r.method} ${new URL(r.url).pathname.replace(prefix, "")}`.includes(match),
    ).length;
  }

  // ---- HTTP ----

  private async handle(url: string, init: FetchInitLike): Promise<FetchResponseLike> {
    const u = new URL(url);
    const route = `${init.method} ${u.pathname.replace(`/repos/${this.owner}/${this.name}`, "")}`;
    this.requests.push({ method: init.method, url, headers: { ...init.headers }, body: init.body });
    const fault = this.faults.find((f) => route.includes(f.match) && (f.times ?? 1) > 0);
    if (fault) {
      fault.times = (fault.times ?? 1) - 1;
      if (fault.networkError) throw new Error("connection reset");
      if (fault.hang) return new Promise<FetchResponseLike>(() => undefined);
      return reply(fault.status ?? 500, fault.body ?? { message: "fault" }, fault.headers);
    }
    if (init.headers.Authorization !== `Bearer ${this.token}`)
      return reply(401, { message: "Bad credentials" });
    const prefix = `/repos/${this.owner}/${this.name}`;
    if (u.pathname === "/graphql" && init.method === "POST" && this.options.graphql !== false) {
      return this.graphql(JSON.parse(init.body ?? "{}") as { query?: string });
    }
    if (!u.pathname.startsWith(prefix)) return reply(404, { message: "Not Found" });
    const path = decodeURIComponent(u.pathname.slice(prefix.length));
    const body = init.body === undefined ? {} : (JSON.parse(init.body) as Body);
    if (
      init.method !== "GET" &&
      (this.options.archived === true || this.options.canPush === false)
    ) {
      return reply(403, { message: "Resource not accessible" });
    }
    return this.route(init.method, path, u.searchParams, body);
  }

  /** The batched blob read of the GraphQL transport: `bN:object(oid:"<sha>"){...on Blob{...}}` per blob. */
  private graphql(body: { query?: string }): FetchResponseLike {
    const query = body.query ?? "";
    const repo: Record<string, Json> = {};
    for (const m of query.matchAll(/(b\d+):object\(oid:"([0-9a-f]+)"\)/g)) {
      const bytes = this.blobs.get(m[2]!);
      repo[m[1]!] = bytes
        ? {
            isBinary: bytes.includes(0),
            isTruncated: false,
            text: bytes.includes(0) ? null : new TextDecoder().decode(bytes),
          }
        : null;
    }
    return reply(200, { data: { repository: repo } });
  }

  private route(method: string, path: string, q: URLSearchParams, body: Body): FetchResponseLike {
    let m: RegExpExecArray | null;
    if (method === "GET" && path === "") {
      const visibility = this.options.visibility ?? "private";
      return reply(200, {
        name: this.name,
        owner: { login: this.owner },
        private: visibility !== "public",
        visibility,
        default_branch: this.options.branch ?? "main",
        archived: this.options.archived === true,
        permissions: { push: this.options.canPush !== false },
      });
    }
    if (method === "GET" && (m = /^\/git\/ref\/heads\/(.+)$/.exec(path))) {
      const sha = this.refs.get(m[1]!);
      return sha
        ? reply(200, { object: { sha, type: "commit" } })
        : reply(404, { message: "Not Found" });
    }
    if (method === "GET" && (m = /^\/git\/commits\/(\w+)$/.exec(path))) {
      const c = this.commits.get(m[1]!);
      return c ? reply(200, commitJson(c, false)) : reply(404, { message: "Not Found" });
    }
    if (method === "GET" && (m = /^\/compare\/(\w+)\.\.\.(\w+)$/.exec(path))) {
      const [base, head] = [m[1]!, m[2]!];
      if (!this.commits.has(base) || !this.commits.has(head))
        return reply(404, { message: "Not Found" });
      const status =
        base === head
          ? "identical"
          : this.descends(head, base)
            ? "ahead"
            : this.descends(base, head)
              ? "behind"
              : "diverged";
      return reply(200, { status });
    }
    if (method === "GET" && (m = /^\/git\/trees\/(\w+)$/.exec(path))) {
      const t = this.trees.get(m[1]!);
      if (!t) return reply(404, { message: "Not Found" });
      const all = [...t].sort(([a], [b]) => (a < b ? -1 : 1));
      const limit = this.options.treeLimit ?? Infinity;
      const shown = all.slice(0, limit).map(([p, e]) => ({
        path: p,
        mode: e.mode,
        type: e.type,
        sha: e.sha,
        ...(e.type === "blob" ? { size: this.blobs.get(e.sha)!.length } : {}),
      }));
      return reply(200, { sha: m[1]!, tree: shown, truncated: all.length > limit });
    }
    if (method === "GET" && (m = /^\/git\/blobs\/(\w+)$/.exec(path))) {
      const b = this.blobs.get(m[1]!);
      return b
        ? reply(200, {
            sha: m[1]!,
            encoding: "base64",
            content: bytesToBase64(b).replace(/(.{60})/g, "$1\n"),
          })
        : reply(404, { message: "Not Found" });
    }
    if (method === "POST" && path === "/git/blobs") {
      const bytes = base64ToBytes(body.content!);
      return bytes
        ? reply(201, { sha: this.storeBlob(bytes) })
        : reply(422, { message: "bad content" });
    }
    if (method === "POST" && path === "/git/trees") return this.postTree(body);
    if (method === "POST" && path === "/git/commits") {
      const tree = body.tree as string;
      const parents = body.parents ?? [];
      if (!this.trees.has(tree) || parents.some((p) => !this.commits.has(p))) {
        return reply(422, { message: "Tree or parent does not exist" });
      }
      return reply(201, { sha: this.storeCommit(tree, parents, body.message!) });
    }
    if (method === "POST" && path === "/git/refs") {
      const branch = body.ref!.replace(/^refs\/heads\//, "");
      if (this.refs.has(branch)) return reply(422, { message: "Reference already exists" });
      if (!this.commits.has(body.sha!)) return reply(422, { message: "Object does not exist" });
      this.refs.set(branch, body.sha!);
      return reply(201, { ref: `refs/heads/${branch}` });
    }
    if (method === "PATCH" && (m = /^\/git\/refs\/heads\/(.+)$/.exec(path))) {
      const cur = this.refs.get(m[1]!);
      const sha = body.sha!;
      if (!cur) return reply(422, { message: "Reference does not exist" });
      if (!this.commits.has(sha)) return reply(422, { message: "Object does not exist" });
      if (body.force !== true && !this.descends(sha, cur))
        return reply(422, { message: "Update is not a fast forward" });
      this.refs.set(m[1]!, sha);
      return reply(200, { ref: `refs/heads/${m[1]!}` });
    }
    if (method === "GET" && path === "/commits") {
      const branch = q.get("sha") ?? "";
      const file = q.get("path") ?? "";
      const per = Number(q.get("per_page") ?? 30);
      const page = Number(q.get("page") ?? 1);
      const touching: FakeCommit[] = [];
      for (
        let sha = this.refs.get(branch) ?? (this.commits.has(branch) ? branch : undefined);
        sha;
        sha = this.commits.get(sha)!.parents[0]
      ) {
        const c = this.commits.get(sha)!;
        const here = this.trees.get(c.tree)!.get(file)?.sha;
        const prev = c.parents[0]
          ? this.trees.get(this.commits.get(c.parents[0])!.tree)!.get(file)?.sha
          : undefined;
        if (here !== prev) touching.push(c);
      }
      return reply(
        200,
        touching.slice((page - 1) * per, page * per).map((c) => commitJson(c, true)),
      );
    }
    return reply(404, { message: "Not Found" });
  }

  private postTree(body: Body): FetchResponseLike {
    const base = body.base_tree;
    let next = new Map<string, FakeEntry>();
    if (typeof base === "string") {
      const t = this.trees.get(base);
      if (!t) return reply(422, { message: "base_tree does not exist" });
      next = new Map(t);
    }
    for (const raw of body.tree as TreeItem[]) {
      const path = raw.path;
      if (raw.sha === null) next.delete(path);
      else if (typeof raw.content === "string") {
        next.set(path, {
          mode: raw.mode,
          type: "blob",
          sha: this.storeBlob(enc.encode(raw.content)),
        });
      } else if (typeof raw.sha === "string" && this.blobs.has(raw.sha)) {
        next.set(path, { mode: raw.mode, type: "blob", sha: raw.sha });
      } else return reply(422, { message: "tree entry has no valid content or sha" });
    }
    return reply(201, { sha: this.storeTree(next) });
  }

  private descends(sha: string, ancestor: string): boolean {
    for (let cur: string | undefined = sha; cur; cur = this.commits.get(cur)?.parents[0]) {
      if (cur === ancestor) return true;
    }
    return false;
  }

  private storeBlob(bytes: Uint8Array): string {
    const sha = this.options.gitBlobIds
      ? createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
      : digest(`blob:${bytesToBase64(bytes)}`);
    this.blobs.set(sha, bytes);
    return sha;
  }

  private storeTree(entries: Map<string, FakeEntry>): string {
    const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : 1));
    const sha = digest(`tree:${JSON.stringify(sorted)}`);
    this.trees.set(sha, entries);
    return sha;
  }

  private storeCommit(tree: string, parents: string[], message: string): string {
    const date = new Date(Date.UTC(2026, 11, 6, 0, 0, this.clock++)).toISOString();
    const sha = digest(`commit:${tree}:${parents.join(",")}:${message}:${date}`);
    this.commits.set(sha, { sha, tree, parents, message, date });
    return sha;
  }
}

function commitJson(c: FakeCommit, nested: boolean): Json {
  const core = {
    message: c.message,
    tree: { sha: c.tree },
    author: { date: c.date, name: "alice", email: "a@example.com" },
    ...(nested ? {} : { parents: c.parents.map((sha) => ({ sha })) }),
  };
  return nested
    ? { sha: c.sha, commit: core, parents: c.parents.map((sha) => ({ sha })) }
    : { sha: c.sha, ...core };
}

function reply(
  status: number,
  body: Json,
  headers: Record<string, string> = {},
): FetchResponseLike {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status,
    headers: { get: (name) => lower.get(name.toLowerCase()) ?? null },
    text: () => Promise.resolve(JSON.stringify(body)),
  };
}
