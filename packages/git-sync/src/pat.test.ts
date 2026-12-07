import { describe, expect, it } from "vitest";
import {
  checkTokenForRepo,
  containsGithubToken,
  createMemoryTokenVault,
  createPatProvider,
  isBranchName,
  maskGithubTokens,
  normalizePat,
  parseTokenExpiration,
  type PatFetch,
  type TokenVault,
} from "./pat";

const TOKEN = `github_pat_11ABCDEFG0${"x".repeat(70)}`;
const NOW = Date.UTC(2026, 11, 6);

function headers(h: Record<string, string> = {}): { get(name: string): string | null } {
  const lower = new Map(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (n) => lower.get(n.toLowerCase()) ?? null };
}

const repoBody = (over: Record<string, unknown> = {}): unknown => ({
  name: "notes",
  owner: { login: "octo" },
  private: true,
  visibility: "private",
  default_branch: "main",
  permissions: { admin: false, push: true, pull: true },
  ...over,
});

function fakeFetch(status: number, body: unknown, h: Record<string, string> = {}) {
  const calls: { url: string; headers: Readonly<Record<string, string>> }[] = [];
  const fetch: PatFetch = (url, init) => {
    calls.push({ url, headers: init.headers });
    return Promise.resolve({ status, headers: headers(h), json: () => Promise.resolve(body) });
  };
  return { fetch, calls };
}

const rejection = async (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

describe("token shapes", () => {
  it("accepts fine-grained and classic PATs, trimmed, and nothing else", () => {
    expect(normalizePat(`  ${TOKEN}\n`)).toBe(TOKEN);
    expect(normalizePat(`ghp_${"a".repeat(36)}`)).toBe(`ghp_${"a".repeat(36)}`);
    for (const bad of ["", "hello", `gho_${"a".repeat(36)}`, `${TOKEN} extra`, "github_pat_short"])
      expect(normalizePat(bad), bad).toBeNull();
  });

  it("masks every GitHub token prefix in free text", () => {
    const text = `a ${TOKEN} b ghp_abc123 c gho_x d ghu_y e ghr_z f ghs_w`;
    const masked = maskGithubTokens(text);
    expect(masked).toBe("a github_pat_*** b ghp_*** c gho_*** d ghu_*** e ghr_*** f ghs_***");
    expect(containsGithubToken(text)).toBe(true);
    expect(masked).not.toContain(TOKEN);
  });

  it("parses GitHub's expiration header", () => {
    expect(parseTokenExpiration("2027-01-31 00:00:00 UTC")).toBe(Date.UTC(2027, 0, 31));
    expect(parseTokenExpiration("2027-01-31 01:00:00 +0100")).toBe(Date.UTC(2027, 0, 31));
    expect(parseTokenExpiration(null)).toBeNull();
    expect(parseTokenExpiration("soon")).toBeNull();
  });

  it("checks branch names like git", () => {
    for (const ok of ["main", "feature/x", "v1.2"]) expect(isBranchName(ok), ok).toBe(true);
    for (const bad of [
      "",
      "a..b",
      "/main",
      "main/",
      "a b",
      "a~1",
      "x.lock",
      ".hidden",
      "-x",
      "a\\b",
    ])
      expect(isBranchName(bad), bad).toBe(false);
  });
});

describe("checkTokenForRepo (the one validation request)", () => {
  it("sends one GET to the repository with the token and reads the repo facts and expiry", async () => {
    const f = fakeFetch(200, repoBody(), {
      "github-authentication-token-expiration": "2027-03-01 00:00:00 UTC",
    });
    const r = await checkTokenForRepo(f.fetch, { owner: "octo", name: "notes" }, TOKEN, () => NOW);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.url).toBe("https://api.github.com/repos/octo/notes");
    expect(f.calls[0]?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(r.repo).toEqual({
      owner: "octo",
      name: "notes",
      visibility: "private",
      defaultBranch: "main",
      canPush: true,
    });
    expect(r.expiresAt).toBe(Date.UTC(2027, 2, 1));
  });

  it.each([
    [401, {}, "unauthorized"],
    [403, {}, "forbidden"],
    [
      403,
      { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / 1000 + 60) },
      "rate-limited",
    ],
    [404, {}, "not-found"],
    [502, {}, "server"],
    [302, {}, "invalid-response"],
  ] as const)("maps HTTP %i to an error code without the token", async (status, h, code) => {
    const f = fakeFetch(status, { message: `echo ${TOKEN}` }, h);
    const e = await rejection(
      checkTokenForRepo(f.fetch, { owner: "octo", name: "notes" }, TOKEN, () => NOW),
    );
    expect(e).toMatchObject({ code });
    expect(JSON.stringify(e)).not.toContain(TOKEN);
  });

  it("refuses a malformed repository description and network failures", async () => {
    const bad = fakeFetch(200, { name: "notes" });
    expect(
      await rejection(
        checkTokenForRepo(bad.fetch, { owner: "octo", name: "notes" }, TOKEN, () => NOW),
      ),
    ).toMatchObject({
      code: "invalid-response",
    });
    const down: PatFetch = () => Promise.reject(new Error(`boom ${TOKEN}`));
    const e = await rejection(
      checkTokenForRepo(down, { owner: "octo", name: "notes" }, TOKEN, () => NOW),
    );
    expect(e).toMatchObject({ code: "network" });
    expect(JSON.stringify(e)).not.toContain(TOKEN);
  });

  it("never builds a URL from an invalid owner or name", async () => {
    const f = fakeFetch(200, repoBody());
    for (const repo of [
      { owner: "a/b", name: "x" },
      { owner: "o", name: ".." },
      { owner: "o", name: "a?b" },
    ]) {
      expect(await rejection(checkTokenForRepo(f.fetch, repo, TOKEN, () => NOW))).toMatchObject({
        code: "not-found",
      });
    }
    expect(f.calls).toHaveLength(0);
  });
});

describe("PAT provider", () => {
  const connectReq = {
    owner: "octo",
    name: "notes",
    branch: null,
    token: ` ${TOKEN} `,
    remember: false,
  };

  function provider(
    body: unknown,
    vault: TokenVault = createMemoryTokenVault(),
    expiresAt: number | null = null,
  ) {
    let checks = 0;
    const p = createPatProvider({
      vault,
      now: () => NOW,
      check: (repo, token) => {
        checks++;
        const f = fakeFetch(200, body);
        return checkTokenForRepo(f.fetch, repo, token, () => NOW).then((r) => ({
          ...r,
          expiresAt,
        }));
      },
    });
    return { p, checks: () => checks, vault };
  }

  it("is signed out until connected; getToken rejects signed-out", async () => {
    const { p } = provider(repoBody());
    expect(await p.status()).toEqual({
      state: "signed-out",
      login: null,
      expiresAt: null,
      sessionOnly: false,
    });
    expect(await rejection(p.getToken())).toMatchObject({ code: "signed-out" });
  });

  it("connects with one check, keeps the trimmed token for the default branch, and signs out", async () => {
    const { p, checks } = provider(repoBody());
    const r = await p.connect(connectReq);
    expect(checks()).toBe(1);
    expect(r.target).toEqual({ owner: "octo", name: "notes", branch: "main" });
    expect(r.status).toMatchObject({ state: "signed-in", sessionOnly: true });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(await p.getToken()).toBe(TOKEN);
    await p.signOut();
    expect(await p.target()).toBeNull();
    expect(await rejection(p.getToken())).toMatchObject({ code: "signed-out" });
  });

  it("refuses a token that cannot push, a non-token and a bad branch, and keeps nothing", async () => {
    const readOnly = provider(repoBody({ permissions: { push: false, pull: true } }));
    expect(await rejection(readOnly.p.connect(connectReq))).toMatchObject({ code: "forbidden" });
    expect(await readOnly.vault.load()).toBeNull();
    const any = provider(repoBody());
    expect(await rejection(any.p.connect({ ...connectReq, token: "password" }))).toMatchObject({
      code: "unauthorized",
    });
    expect(await rejection(any.p.connect({ ...connectReq, branch: "a..b" }))).toMatchObject({
      code: "not-found",
    });
    expect(any.checks()).toBe(0);
    expect(await any.vault.load()).toBeNull();
  });

  it("refuses an answer for another repository", async () => {
    const other = provider(repoBody({ name: "other" }));
    expect(await rejection(other.p.connect(connectReq))).toMatchObject({ code: "not-found" });
  });

  it("reports an expired token and refuses to hand it out", async () => {
    const { p } = provider(repoBody(), createMemoryTokenVault(), NOW - 1);
    await p.connect(connectReq);
    expect((await p.status()).state).toBe("expired");
    expect(await rejection(p.getToken())).toMatchObject({ code: "unauthorized" });
  });
});
