// Main's side of `window.postapadDesktop.github`: one PAT provider per vault over the safeStorage token store, the
// pinned fetch, and the operation allowlist. Replies are `DesktopGitReply` values; no reply, log line or error message
// ever carries the token (docs/DESKTOP.md section 13).
import type {
  DesktopGitConnectRequest,
  DesktopGitError,
  DesktopGitReply,
  DesktopGitStatus,
  DesktopRepoInfo,
} from "@postapad/core";
import {
  GitHubTransport,
  runtimeTimeout,
  checkTokenForRepo,
  createPatProvider,
  gitSyncFail,
  isGitSyncErrorShape,
  maskGithubTokens,
  type AuthProvider,
  type PatFetch,
  type PatProvider,
  type RepoTarget,
  type RepoTransport,
} from "@postapad/git-sync";
import type { Logger } from "../log";
import { checkOp, type GithubOp } from "./ops";
import {
  createPinnedFetch,
  GithubFenceError,
  type BaseFetch,
  type PinnedFetch,
} from "./pinned-fetch";
import type { GitTokenStore } from "./token-store";

/** Builds the repository transport main runs for a connected vault (the git-sync GitHub REST transport). */
export type TransportFactory = (deps: {
  readonly target: RepoTarget;
  readonly auth: AuthProvider;
  /** Already pinned to `target` and carrying the token: the transport must not add its own Authorization. */
  readonly fetch: PinnedFetch;
}) => RepoTransport;

/** The git-sync GitHub REST transport over main's pinned fetch (the transport's own Authorization is replaced). */
export const githubRestTransport: TransportFactory = ({ target, auth, fetch }) =>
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

export interface GithubGatewayDeps {
  readonly store: GitTokenStore;
  /** The vault the windows have open, or `null`. */
  readonly currentVaultId: () => Promise<string | null>;
  readonly fetch: BaseFetch;
  readonly canRemember: () => boolean;
  /** `null` until the transport is part of this build: every operation but `getRepo` then answers `server`. */
  readonly transportFor: TransportFactory | null;
  readonly log: Pick<Logger, "info" | "error">;
  readonly now: () => number;
}

export interface GithubGateway {
  status(): Promise<DesktopGitStatus>;
  connect(
    req: DesktopGitConnectRequest,
  ): Promise<DesktopGitReply<{ status: DesktopGitStatus; repo: DesktopRepoInfo }>>;
  disconnect(): Promise<void>;
  request(op: unknown, args: unknown): Promise<DesktopGitReply<unknown>>;
}

/** A typed error with the message masked; anything else becomes a generic `server` error. */
export function toReplyError(e: unknown): DesktopGitError {
  if (e instanceof GithubFenceError) return { code: "blocked", message: e.message };
  if (isGitSyncErrorShape(e)) {
    return {
      code: e.code,
      message: maskGithubTokens(e.message),
      ...(typeof e.status === "number" ? { status: e.status } : {}),
      ...(typeof e.retryAfterMs === "number" ? { retryAfterMs: e.retryAfterMs } : {}),
    };
  }
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError"))
    return { code: "timeout", message: "GitHub did not answer in time" };
  return { code: "network", message: "Could not reach GitHub" };
}

const asPatFetch =
  (f: PinnedFetch): PatFetch =>
  (url, init) =>
    f(url, init);

export function createGithubGateway(deps: GithubGatewayDeps): GithubGateway {
  const { store, log } = deps;
  const providers = new Map<string, PatProvider>();
  /** One transport per vault and target; rebuilt after a reconnect. */
  const transports = new Map<string, { key: string; transport: RepoTransport }>();

  const providerFor = (vaultId: string): PatProvider => {
    let p = providers.get(vaultId);
    if (!p) {
      p = createPatProvider({
        vault: store.vaultFor(vaultId),
        now: deps.now,
        // The candidate token goes only through a fetch pinned to the repository being connected.
        check: (repo, token) =>
          checkTokenForRepo(
            asPatFetch(
              createPinnedFetch({
                fetch: deps.fetch,
                target: { owner: repo.owner, name: repo.name, branch: null },
                token: () => Promise.resolve(token),
              }),
            ),
            repo,
            token,
            deps.now,
          ),
      });
      providers.set(vaultId, p);
    }
    return p;
  };

  const statusFor = async (vaultId: string | null): Promise<DesktopGitStatus> => {
    const canRemember = deps.canRemember();
    if (vaultId === null)
      return {
        target: null,
        state: "signed-out",
        login: null,
        expiresAt: null,
        sessionOnly: false,
        canRemember,
      };
    const p = providerFor(vaultId);
    const [s, target] = await Promise.all([p.status(), p.target()]);
    return { ...s, target, canRemember };
  };

  const transportFor = (vaultId: string, target: RepoTarget, auth: PatProvider): RepoTransport => {
    if (deps.transportFor === null)
      throw gitSyncFail("server", "GitHub transport is not available");
    const key = `${target.owner}/${target.name}#${target.branch}`;
    const known = transports.get(vaultId);
    if (known?.key === key) return known.transport;
    const transport = deps.transportFor({
      target,
      auth,
      fetch: createPinnedFetch({ fetch: deps.fetch, target, token: () => auth.getToken() }),
    });
    transports.set(vaultId, { key, transport });
    return transport;
  };

  return {
    async status() {
      return statusFor(await deps.currentVaultId());
    },

    async connect(req) {
      const vaultId = await deps.currentVaultId();
      if (vaultId === null)
        return { ok: false, error: { code: "signed-out", message: "No vault is open" } };
      try {
        const r = await providerFor(vaultId).connect(req);
        transports.delete(vaultId);
        log.info("github-connected", { sessionOnly: r.status.sessionOnly });
        return { ok: true, value: { status: await statusFor(vaultId), repo: r.repo } };
      } catch (e) {
        const error = toReplyError(e);
        log.error("github-connect-failed", { code: error.code });
        return { ok: false, error };
      }
    },

    async disconnect() {
      const vaultId = await deps.currentVaultId();
      if (vaultId === null) return;
      await providerFor(vaultId).signOut();
      transports.delete(vaultId);
      log.info("github-disconnected", {});
    },

    async request(op, args) {
      const vaultId = await deps.currentVaultId();
      if (vaultId === null)
        return { ok: false, error: { code: "signed-out", message: "No vault is open" } };
      const provider = providerFor(vaultId);
      const target = await provider.target();
      if (target === null)
        return { ok: false, error: { code: "signed-out", message: "Not connected to GitHub" } };
      const refused = checkOp(op, args, target);
      if (refused !== null) {
        log.error("github-op-refused", { rule: refused });
        return {
          ok: false,
          error: { code: "blocked", message: `Operation refused (${refused})` },
        };
      }
      try {
        if (op === "getRepo" && deps.transportFor === null) {
          const pinned = createPinnedFetch({
            fetch: deps.fetch,
            target,
            token: () => provider.getToken(),
          });
          const r = await checkTokenForRepo(
            asPatFetch(pinned),
            target,
            await provider.getToken(),
            deps.now,
          );
          return { ok: true, value: r.repo };
        }
        const transport = transportFor(vaultId, target, provider);
        const method = transport[op as GithubOp] as
          ((...a: unknown[]) => Promise<unknown>) | undefined;
        // `getBlobs` is optional: a transport without it answers nothing, and the engine reads each blob itself.
        if (method === undefined && op === "getBlobs") return { ok: true, value: new Map() };
        if (method === undefined) throw new Error("No such operation");
        const value = await method.apply(transport, args as unknown[]);
        return { ok: true, value };
      } catch (e) {
        const error = toReplyError(e);
        log.error("github-request-failed", { op: op as string, code: error.code });
        return { ok: false, error };
      }
    },
  };
}
