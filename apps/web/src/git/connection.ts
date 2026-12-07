// The git backup connection as the settings page and the sync engine see it, the same on both platforms
// (docs/GIT-SYNC.md section 6). Web: the PAT provider in the page, its token wrapped in the profile's IndexedDB (or
// memory only) and requests to `https://api.github.com` from the page. Desktop: everything through
// `PlatformBridge.desktop.github`; Electron main keeps the token and makes the requests, the page never sees it.
import type { DesktopApi, PlatformBridge } from "../platform";
import { profileStoreNames } from "@postapad/core";
import { githubFetch } from "../net/github";
import { openSecretStore } from "./secret-store";
import { createWebTokenVault } from "./token-vault";
import {
  GitHubTransport,
  runtimeTimeout,
  checkTokenForRepo,
  createMemoryTokenVault,
  createPatProvider,
  gitSyncFail,
  GitSyncError,
  isGitSyncErrorShape,
  type AuthProvider,
  type AuthStatus,
  type PatConnectRequest,
  type PatFetch,
  type RepoInfo,
  type RepoTarget,
  type RepoTransport,
  type TokenVault,
} from "@postapad/git-sync";

export interface GitConnectionStatus extends AuthStatus {
  /** The connected repository and branch, or `null` when not connected. */
  readonly target: RepoTarget | null;
  /** A remembered token survives a reload or restart on this device (IndexedDB / OS encryption available). */
  readonly canRemember: boolean;
}

export interface GitConnection {
  readonly platform: "web" | "desktop";
  status(): Promise<GitConnectionStatus>;
  /** Checks the token with one request and keeps it. Rejects with `GitSyncErrorInfo` (message safe to show). */
  connect(request: PatConnectRequest): Promise<{ status: GitConnectionStatus; repo: RepoInfo }>;
  /** Forgets the token on this device. */
  disconnect(): Promise<void>;
  /** The transport bound to the connected repository; rejects `signed-out` when not connected. */
  transport(): Promise<RepoTransport>;
}

/** Builds the git-sync GitHub REST transport for the web (it adds the token from `auth` to each request). */
export type WebTransportFactory = (deps: {
  readonly target: RepoTarget;
  readonly auth: AuthProvider;
  readonly fetch: (url: string, init?: RequestInit) => Promise<Response>;
}) => RepoTransport;

export interface WebGitConnectionDeps {
  /** Where a remembered token goes (`createWebTokenVault` over the profile's secrets database). */
  readonly remembered: TokenVault | null;
  readonly fetch: (url: string, init?: RequestInit) => Promise<Response>;
  readonly now: () => number;
  /** `null` until the transport is part of the build. */
  readonly transportFor: WebTransportFactory | null;
}

/** The git-sync GitHub REST transport over the page's GitHub-only fetch. */
export const webGithubTransport: WebTransportFactory = ({ target, auth, fetch }) =>
  new GitHubTransport({
    repo: target,
    auth,
    fetch: (url, init) =>
      fetch(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body === undefined ? {} : { body: init.body }),
        ...(init.signal instanceof AbortSignal ? { signal: init.signal } : {}),
      }),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    startTimeout: runtimeTimeout,
  });

/** The web dependencies for one profile: its own secrets database (a postapad-prefixed name), `githubFetch`, the REST transport. */
export function webGitConnectionDeps(profileId: string): WebGitConnectionDeps {
  const remembered =
    typeof indexedDB === "undefined" || typeof crypto === "undefined"
      ? null
      : createWebTokenVault(
          openSecretStore(profileStoreNames(profileId).gitSecretsDb),
          crypto.subtle,
          profileStoreNames(profileId).gitTokenChannel,
        );
  return {
    remembered,
    fetch: githubFetch,
    now: () => Date.now(),
    transportFor: webGithubTransport,
  };
}

/**
 * Web: one PAT provider whose vault routes `remember: true` to the wrapped IndexedDB store and `remember: false` to
 * memory; a save to one clears the other.
 */
export function createWebGitConnection(deps: WebGitConnectionDeps): GitConnection {
  const memory = createMemoryTokenVault();
  const remembered = deps.remembered;
  /** True while the token is the session-only one. */
  let inMemory = false;
  const vault: TokenVault = {
    async load() {
      return (await memory.load()) ?? (remembered ? remembered.load() : null);
    },
    async save(token, remember) {
      await memory.clear();
      inMemory = false;
      if (remember && remembered) return remembered.save(token, true);
      await remembered?.clear();
      inMemory = true;
      return memory.save(token, false);
    },
    sessionOnly: () => inMemory,
    async clear() {
      inMemory = false;
      await memory.clear();
      await remembered?.clear();
    },
  };
  const patFetch: PatFetch = (url, init) => deps.fetch(url, init);
  const provider = createPatProvider({
    vault,
    now: deps.now,
    check: (repo, token) => checkTokenForRepo(patFetch, repo, token, deps.now),
  });
  const canRemember = remembered !== null;
  let cached: { key: string; transport: RepoTransport } | null = null;
  const status = async (): Promise<GitConnectionStatus> => ({
    ...(await provider.status()),
    target: await provider.target(),
    canRemember,
  });
  return {
    platform: "web",
    status,
    async connect(request) {
      const r = await provider.connect(request);
      cached = null;
      return { status: await status(), repo: r.repo };
    },
    async disconnect() {
      cached = null;
      await provider.signOut();
    },
    async transport() {
      const target = await provider.target();
      if (target === null) throw gitSyncFail("signed-out", "Not connected to GitHub");
      if (deps.transportFor === null)
        throw gitSyncFail("server", "GitHub transport is not available");
      const key = `${target.owner}/${target.name}#${target.branch}`;
      if (cached?.key !== key)
        cached = {
          key,
          transport: deps.transportFor({ target, auth: provider, fetch: deps.fetch }),
        };
      return cached.transport;
    },
  };
}

type DesktopGithub = NonNullable<DesktopApi["github"]>;

const asError = (e: unknown): GitSyncError =>
  isGitSyncErrorShape(e)
    ? GitSyncError.from(e)
    : gitSyncFail("network", "The desktop app did not answer");

/** Desktop: a `RepoTransport` whose every method is one allowlisted `github.request` call into main. */
export function createDesktopRepoTransport(github: DesktopGithub): RepoTransport {
  const call = async <T>(op: keyof RepoTransport, args: unknown[]): Promise<T> => {
    let reply: Awaited<ReturnType<DesktopGithub["request"]>>;
    try {
      reply = await github.request(op, args);
    } catch (e) {
      throw asError(e);
    }
    if (!reply.ok) throw asError(reply.error);
    return reply.value as T;
  };
  return {
    getRepo: () => call("getRepo", []),
    getHead: (branch) => call("getHead", [branch]),
    getCommit: (sha) => call("getCommit", [sha]),
    compareCommits: (base, head) => call("compareCommits", [base, head]),
    getTree: (sha) => call("getTree", [sha]),
    getBlob: (sha) => call("getBlob", [sha]),
    getBlobs: (shas) => call("getBlobs", [shas]),
    createBlob: (bytes) => call("createBlob", [bytes]),
    createTree: (req) => call("createTree", [{ baseTree: req.baseTree, changes: req.changes }]),
    createCommit: (req) =>
      call("createCommit", [{ message: req.message, tree: req.tree, parents: req.parents }]),
    updateRef: (req) =>
      call("updateRef", [{ branch: req.branch, sha: req.sha, expected: req.expected }]),
    listPathHistory: (branch, path, cursor) =>
      call("listPathHistory", cursor === undefined ? [branch, path] : [branch, path, cursor]),
  };
}

/** Desktop: status and connect go to main; the token crosses IPC once, inside `connect`, and never comes back. */
export function createDesktopGitConnection(github: DesktopGithub): GitConnection {
  const transport = createDesktopRepoTransport(github);
  return {
    platform: "desktop",
    status: () => github.status(),
    async connect(request) {
      const reply = await github.connect({
        owner: request.owner,
        name: request.name,
        branch: request.branch,
        token: request.token,
        remember: request.remember,
      });
      if (!reply.ok) throw asError(reply.error);
      return reply.value;
    },
    disconnect: () => github.disconnect(),
    async transport() {
      const s = await github.status();
      if (s.target === null) throw gitSyncFail("signed-out", "Not connected to GitHub");
      return transport;
    },
  };
}

/** The connection for this page: desktop through the bridge, web with the given web dependencies. */
export function gitConnectionFor(
  platform: PlatformBridge,
  web: () => WebGitConnectionDeps,
): GitConnection {
  if (!platform.desktop) return createWebGitConnection(web());
  if (!platform.desktop.github)
    throw new Error("This desktop app has no git backup (shell API 6 needed)");
  return createDesktopGitConnection(platform.desktop.github);
}
