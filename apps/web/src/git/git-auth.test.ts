// Web token at rest (wrap/unwrap with a non-extractable key, memory-only mode) and the desktop bridge proxy.
import { afterEach, describe, expect, it } from "vitest";
import type { DesktopApi } from "../platform";
import {
  createDesktopGitConnection,
  createDesktopRepoTransport,
  createWebGitConnection,
} from "./connection";
import {
  createMemorySecretStore,
  createWebTokenVault,
  unwrapToken,
  wrapToken,
} from "./token-vault";

const subtle = globalThis.crypto.subtle;
const TOKEN = `github_pat_11ABCDEFG0${"y".repeat(70)}`;
const TARGET = { owner: "octo", name: "notes", branch: "main" };
const NOW = Date.UTC(2026, 11, 6);

const bytesContain = (hay: ArrayBuffer | Uint8Array, needle: string): boolean =>
  Buffer.from(hay instanceof Uint8Array ? hay : new Uint8Array(hay)).includes(Buffer.from(needle));

describe("wrapped token", () => {
  it("round-trips, and the key cannot be exported", async () => {
    const rec = await wrapToken(subtle, { token: TOKEN, target: TARGET, expiresAt: null });
    expect(rec.key.extractable).toBe(false);
    expect(rec.key.algorithm).toMatchObject({ name: "AES-GCM", length: 256 });
    await expect(subtle.exportKey("raw", rec.key)).rejects.toThrow();
    expect(bytesContain(rec.data, TOKEN)).toBe(false);
    expect(bytesContain(rec.data, "github_pat_")).toBe(false);
    expect(await unwrapToken(subtle, rec)).toEqual({
      token: TOKEN,
      target: TARGET,
      expiresAt: null,
    });
  });

  it("is bound to its repository and detects tampering", async () => {
    const rec = await wrapToken(subtle, { token: TOKEN, target: TARGET, expiresAt: null });
    expect(await unwrapToken(subtle, { ...rec, target: { ...TARGET, name: "other" } })).toBeNull();
    expect(await unwrapToken(subtle, { ...rec, target: { ...TARGET, branch: "dev" } })).toBeNull();
    const data = new Uint8Array(rec.data.slice(0));
    data[0] = (data[0] ?? 0) ^ 1;
    expect(await unwrapToken(subtle, { ...rec, data: data.buffer })).toBeNull();
    expect(await unwrapToken(subtle, { ...rec, v: 2 })).toBeNull();
    expect(await unwrapToken(subtle, null)).toBeNull();
  });

  it("the token vault drops a record that no longer opens", async () => {
    const store = createMemorySecretStore();
    const rec = await wrapToken(subtle, { token: TOKEN, target: TARGET, expiresAt: null });
    await store.put({ ...rec, target: { ...TARGET, name: "moved" } });
    expect(await createWebTokenVault(store, subtle).load()).toBeNull();
    expect(store.peek()).toBeNull();
  });
});

function repoFetch() {
  const calls: string[] = [];
  const fetch = (url: string): Promise<Response> => {
    calls.push(url);
    return Promise.resolve(
      new Response(
        JSON.stringify({
          name: "notes",
          owner: { login: "octo" },
          visibility: "private",
          default_branch: "main",
          permissions: { push: true },
        }),
        {
          status: 200,
          headers: { "github-authentication-token-expiration": "2027-01-01 00:00:00 UTC" },
        },
      ),
    );
  };
  return { fetch, calls };
}

/** Records every localStorage write: the token must never go there (settings export reads localStorage). */
function watchLocalStorage(): string[] {
  const writes: string[] = [];
  const ls = {
    length: 0,
    key: () => null,
    getItem: () => null,
    setItem: (k: string, v: string) => writes.push(`${k}=${v}`),
    removeItem: () => undefined,
    clear: () => undefined,
  };
  Object.defineProperty(globalThis, "localStorage", { value: ls, configurable: true });
  return writes;
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, "localStorage");
});

describe("web connection", () => {
  const req = (remember: boolean) => ({
    owner: "octo",
    name: "notes",
    branch: null,
    token: TOKEN,
    remember,
  });

  it("remembered: the IndexedDB record holds only ciphertext and a non-extractable key", async () => {
    const writes = watchLocalStorage();
    const store = createMemorySecretStore();
    const f = repoFetch();
    const c = createWebGitConnection({
      remembered: createWebTokenVault(store, subtle),
      fetch: f.fetch,
      now: () => NOW,
      transportFor: null,
    });
    const r = await c.connect(req(true));
    expect(f.calls).toEqual(["https://api.github.com/repos/octo/notes"]);
    expect(r.status).toMatchObject({
      state: "signed-in",
      sessionOnly: false,
      canRemember: true,
      target: TARGET,
    });
    expect(r.status.expiresAt).toBe(Date.UTC(2027, 0, 1));
    const rec = store.peek();
    expect(rec).not.toBeNull();
    expect(rec?.key.extractable).toBe(false);
    expect(bytesContain(rec!.data, TOKEN)).toBe(false);
    expect(JSON.stringify(rec)).not.toContain("github_pat_");
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(writes).toEqual([]);
    // A new page (same profile) finds the token again through the wrapped record.
    const again = createWebGitConnection({
      remembered: createWebTokenVault(store, subtle),
      fetch: f.fetch,
      now: () => NOW,
      transportFor: null,
    });
    expect(await again.status()).toMatchObject({ state: "signed-in", target: TARGET });
    await again.disconnect();
    expect(store.peek()).toBeNull();
  });

  it("don't remember: memory only, nothing in IndexedDB or localStorage, gone after a reload", async () => {
    const writes = watchLocalStorage();
    const store = createMemorySecretStore();
    const vault = createWebTokenVault(store, subtle);
    const c = createWebGitConnection({
      remembered: vault,
      fetch: repoFetch().fetch,
      now: () => NOW,
      transportFor: null,
    });
    await c.connect(req(true));
    expect(store.peek()).not.toBeNull();
    const r = await c.connect(req(false));
    expect(r.status).toMatchObject({ state: "signed-in", sessionOnly: true });
    expect(store.peek()).toBeNull();
    expect(writes).toEqual([]);
    const reloaded = createWebGitConnection({
      remembered: createWebTokenVault(store, subtle),
      fetch: repoFetch().fetch,
      now: () => NOW,
      transportFor: null,
    });
    expect(await reloaded.status()).toMatchObject({ state: "signed-out", target: null });
  });

  it("hands the transport factory the provider, never a token value", async () => {
    let seen: unknown = null;
    const c = createWebGitConnection({
      remembered: null,
      fetch: repoFetch().fetch,
      now: () => NOW,
      transportFor: (deps) => {
        seen = deps;
        return createDesktopRepoTransport(null as never);
      },
    });
    await expect(c.transport()).rejects.toMatchObject({ code: "signed-out" });
    await c.connect(req(true));
    expect((await c.status()).sessionOnly).toBe(true); // no IndexedDB: memory only
    await c.transport();
    expect(seen).toMatchObject({ target: TARGET });
    expect(await (seen as { auth: { getToken(): Promise<string> } }).auth.getToken()).toBe(TOKEN);
  });
});

describe("desktop connection (bridge proxy)", () => {
  function fakeGithub() {
    const requests: { op: string; args: readonly unknown[] }[] = [];
    const github: NonNullable<DesktopApi["github"]> = {
      status: () =>
        Promise.resolve({
          target: TARGET,
          state: "signed-in",
          login: null,
          expiresAt: null,
          sessionOnly: false,
          canRemember: true,
        }),
      connect: () =>
        Promise.resolve({
          ok: false,
          error: { code: "unauthorized", message: "GitHub refused the token" },
        }),
      disconnect: () => Promise.resolve(),
      request: (op, args) => {
        requests.push({ op, args });
        return Promise.resolve(
          op === "getHead"
            ? { ok: true, value: "a".repeat(40) }
            : { ok: false, error: { code: "remote-moved", message: "moved" } },
        );
      },
      syncState: () => Promise.resolve(null),
    };
    return { github, requests };
  }

  it("each transport method is one allowlisted op with plain arguments", async () => {
    const f = fakeGithub();
    const t = createDesktopRepoTransport(f.github);
    expect(await t.getHead("main")).toBe("a".repeat(40));
    await expect(
      t.updateRef({ branch: "main", sha: "b".repeat(40), expected: null }),
    ).rejects.toMatchObject({
      code: "remote-moved",
      message: "moved",
    });
    await t.listPathHistory("main", "notes/a.md").catch(() => undefined);
    expect(f.requests).toEqual([
      { op: "getHead", args: ["main"] },
      { op: "updateRef", args: [{ branch: "main", sha: "b".repeat(40), expected: null }] },
      { op: "listPathHistory", args: ["main", "notes/a.md"] },
    ]);
  });

  it("connect errors arrive as GitSyncErrorInfo", async () => {
    const c = createDesktopGitConnection(fakeGithub().github);
    await expect(
      c.connect({ owner: "octo", name: "notes", branch: null, token: TOKEN, remember: true }),
    ).rejects.toMatchObject({
      code: "unauthorized",
      message: "GitHub refused the token",
    });
    expect(c.platform).toBe("desktop");
  });
});
