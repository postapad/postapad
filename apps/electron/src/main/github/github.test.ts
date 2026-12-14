// GitHub in main: the pinned fetch (origin, repository, branch, routes, headers), the operation allowlist, the
// safeStorage token store, and the guarantee that no IPC reply or log line carries the token.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CHANNELS } from "@postapad/core";
import { blobsQuery, type RepoTransport } from "@postapad/git-sync";
import { registerIpc } from "../ipc";
import { createPluginNet } from "../plugins";
import { createGithubGateway, githubRestTransport, type TransportFactory } from "./gateway";
import { checkOp } from "./ops";
import { checkGithubRequest, createPinnedFetch, GithubFenceError } from "./pinned-fetch";

const OFF_AGY = {
  enabled: false,
  available: false,
  name: null,
  version: null,
  checkedVersion: "",
  confirmed: false,
};
import { createGitTokenStore, type SafeStorageLike } from "./token-store";

type Handler = (e: unknown, ...args: unknown[]) => unknown;
const h = vi.hoisted(() => ({ invoke: new Map<string, Handler>() }));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler) => h.invoke.set(channel, fn),
    on: () => undefined,
  },
  app: { getVersion: () => "0.0.0", getPath: () => "documents" },
  BrowserWindow: { fromWebContents: () => null },
  dialog: {},
  shell: {},
}));

const TOKEN = `github_pat_11ABCDEFG0${"z".repeat(70)}`;
const SHA = "a".repeat(40);
const TARGET = { owner: "octo", name: "notes", branch: "main" };
const API = "https://api.github.com/repos/octo/notes";

describe("checkGithubRequest (pinned repository and routes)", () => {
  it.each([
    ["GET", API],
    ["GET", `${API}/git/ref/heads/main`],
    ["PATCH", `${API}/git/refs/heads/main`],
    ["GET", `${API}/git/trees/${SHA}?recursive=1`],
    ["POST", `${API}/git/trees`],
    ["POST", `${API}/git/blobs`],
    ["PUT", `${API}/contents/.gitkeep`],
    ["GET", `${API}/git/blobs/${SHA}`],
    ["POST", `${API}/git/commits`],
    ["GET", `${API}/compare/${SHA}...${"b".repeat(40)}?per_page=1`],
    ["GET", `${API}/commits?path=notes%2Fa.md&sha=main&per_page=30`],
    ["GET", "https://api.github.com/repos/OCTO/Notes"],
  ])("allows %s %s", (method, url) => {
    expect(() => checkGithubRequest(TARGET, url, method)).not.toThrow();
  });

  it.each([
    ["GET", "http://api.github.com/repos/octo/notes", "origin"],
    ["GET", "https://api.github.com:8443/repos/octo/notes", "origin"],
    ["GET", "https://evil.example/repos/octo/notes", "origin"],
    ["GET", "https://api.github.com.evil.example/repos/octo/notes", "origin"],
    ["GET", "https://u:p@api.github.com/repos/octo/notes", "url"],
    ["GET", "https://api.github.com/user", "path"],
    ["GET", "https://api.github.com/user/repos", "path"],
    ["GET", "https://api.github.com/repos/octo/other", "repo"],
    ["GET", "https://api.github.com/repos/octo/notes/../other", "repo"],
    ["GET", "https://api.github.com/repos/octo/notes/%2e%2e/other", "repo"],
    ["GET", "https://api.github.com/repos/octo%2Fnotes/x", "repo"],
    ["DELETE", API, "route"],
    ["GET", `${API}/contents/a.md`, "route"],
    ["PUT", `${API}/contents/a.md`, "route"],
    ["PUT", `${API}/contents/.postapad/.gitkeep`, "route"],
    ["PUT", `${API}/contents/.gitkeep?ref=other`, "query"],
    ["GET", `${API}/contents/.gitkeep`, "route"],
    ["DELETE", `${API}/contents/.gitkeep`, "route"],
    ["GET", `${API}/collaborators`, "route"],
    ["POST", `${API}/git/refs/heads/main`, "route"],
    ["PATCH", `${API}/git/refs/heads/other`, "branch"],
    ["GET", `${API}/git/ref/heads/main%2F..%2Fx`, "branch"],
    ["GET", `${API}/git/trees/${SHA}?recursive=1&x=1`, "query"],
    ["GET", `${API}/commits?sha=other`, "branch"],
    ["GET", `${API}?access_token=x`, "query"],
    ["GET", `${API}/compare/main...other`, "route"],
    ["GET", `${API}/compare/${SHA}...${SHA}?x=1`, "query"],
  ])("refuses %s %s (%s)", (method, url, rule) => {
    expect(() => checkGithubRequest(TARGET, url, method)).toThrow(new GithubFenceError(rule));
  });

  it("a connect check (no branch yet) may only read the repository", () => {
    const t = { owner: "octo", name: "notes", branch: null };
    expect(() => checkGithubRequest(t, API, "GET")).not.toThrow();
    expect(() => checkGithubRequest(t, `${API}/git/ref/heads/main`, "GET")).toThrow(
      GithubFenceError,
    );
  });
});

describe("createPinnedFetch", () => {
  it("sets its own Authorization, keeps only allowlisted headers and never follows redirects", async () => {
    const base = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(new Response("{}")),
    );
    const f = createPinnedFetch({
      fetch: base,
      target: TARGET,
      token: () => Promise.resolve(TOKEN),
    });
    await f(`${API}/git/trees`, {
      method: "POST",
      headers: {
        Authorization: "Bearer other",
        Cookie: "a=b",
        "X-Forwarded-For": "1.2.3.4",
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    const init = base.mock.calls[0]![1];
    expect(init.headers).toEqual({
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28",
      authorization: `Bearer ${TOKEN}`,
    });
    expect(init.redirect).toBe("manual");
    expect(init.credentials).toBe("omit");
  });

  it("a refused request never reaches the network or asks for the token", async () => {
    const base = vi.fn(() => Promise.resolve(new Response("{}")));
    const token = vi.fn(() => Promise.resolve(TOKEN));
    const f = createPinnedFetch({ fetch: base, target: TARGET, token });
    await expect(f("https://api.github.com/repos/octo/other")).rejects.toBeInstanceOf(
      GithubFenceError,
    );
    await expect(f(API, { method: "GET", body: "x" })).rejects.toBeInstanceOf(GithubFenceError);
    expect(base).not.toHaveBeenCalled();
    expect(token).not.toHaveBeenCalled();
  });
});

describe("operation allowlist", () => {
  it.each([
    ["getRepo", []],
    ["getHead", ["main"]],
    ["getTree", [SHA]],
    ["createBlob", [new Uint8Array(3)]],
    [
      "createTree",
      [
        {
          baseTree: null,
          changes: [
            { path: "a/b.md", mode: "100644", text: "x" },
            { path: "c", delete: true },
          ],
        },
      ],
    ],
    ["createCommit", [{ message: "2026-12-06T10:00:00+01:00", tree: SHA, parents: [SHA] }]],
    ["updateRef", [{ branch: "main", sha: SHA, expected: null }]],
    ["compareCommits", [SHA, "b".repeat(40)]],
    ["listPathHistory", ["main", "a.md", null]],
    ["listPathHistory", ["a".repeat(40), "a.md", "2"]],
  ])("allows %s", (op, args) => {
    expect(checkOp(op, args, TARGET)).toBeNull();
  });

  it.each([
    ["fetch", []],
    ["__proto__", []],
    ["constructor", []],
    ["getRepo", ["octo/other"]],
    ["getHead", ["other"]],
    ["getTree", ["HEAD"]],
    ["getBlob", ["../x"]],
    ["createBlob", ["text"]],
    ["createTree", [{ baseTree: null, changes: [{ path: "../x", mode: "100644", text: "x" }] }]],
    [
      "createTree",
      [{ baseTree: null, changes: [{ path: ".git/config", mode: "100644", text: "x" }] }],
    ],
    ["createTree", [{ baseTree: null, changes: [{ path: "/abs", delete: true }] }]],
    [
      "createTree",
      [{ baseTree: null, changes: [{ path: "a", mode: "100644", sha: SHA, text: "x" }] }],
    ],
    ["createTree", [{ baseTree: null, changes: [], owner: "x" }]],
    ["createCommit", [{ message: "m", tree: SHA, parents: [SHA, SHA, SHA] }]],
    ["updateRef", [{ branch: "other", sha: SHA, expected: null }]],
    ["updateRef", [{ branch: "main", sha: SHA, expected: null, force: true }]],
    ["listPathHistory", ["main", "a.md", "x".repeat(513)]],
  ])("refuses %s %j", (op, args) => {
    expect(checkOp(op, args, TARGET)).not.toBeNull();
  });
});

function fakeSafe(available = true): SafeStorageLike {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (s) => Buffer.from(`enc:${Buffer.from(s).toString("hex")}`),
    decryptString: (b) => {
      const t = b.toString();
      if (!t.startsWith("enc:")) throw new Error("bad");
      return Buffer.from(t.slice(4), "hex").toString();
    },
  };
}

function fileStore(safe = fakeSafe()) {
  let file: unknown = null;
  const store = createGitTokenStore({
    safe,
    read: () => file,
    write: (v) => (file = structuredClone(v)),
  });
  return { store, file: () => file };
}

describe("token store (safeStorage)", () => {
  const stored = { token: TOKEN, target: TARGET, expiresAt: null };

  it("remembered: the file holds only the encrypted token", async () => {
    const f = fileStore();
    const r = await f.store.vaultFor("v1").save(stored, true);
    expect(r.sessionOnly).toBe(false);
    expect(JSON.stringify(f.file())).not.toContain(TOKEN);
    // A fresh store (next start) decrypts it again.
    const next = createGitTokenStore({ safe: fakeSafe(), read: f.file, write: () => undefined });
    expect(await next.vaultFor("v1").load()).toEqual(stored);
    expect(await next.vaultFor("v2").load()).toBeNull();
  });

  it("not remembered, or no OS encryption: memory only, nothing written", async () => {
    for (const [safe, remember] of [
      [fakeSafe(true), false],
      [fakeSafe(false), true],
    ] as const) {
      const f = fileStore(safe);
      const v = f.store.vaultFor("v1");
      expect((await v.save(stored, remember)).sessionOnly).toBe(true);
      expect(v.sessionOnly()).toBe(true);
      expect(f.file()).toBeNull();
      expect(await v.load()).toEqual(stored);
    }
  });

  it("a ciphertext that does not decrypt is ignored; forget removes the entry", async () => {
    const f = fileStore();
    await f.store.vaultFor("v1").save(stored, true);
    const broken = createGitTokenStore({
      safe: {
        ...fakeSafe(),
        decryptString: () => {
          throw new Error("other user");
        },
      },
      read: f.file,
      write: () => undefined,
    });
    expect(await broken.vaultFor("v1").load()).toBeNull();
    f.store.forget("v1");
    expect(f.file()).toEqual({ version: 1, vaults: {} });
  });
});

/** A RepoTransport that tries the pinned fetch with whatever URL a buggy transport might build. */
const probingTransport: TransportFactory = ({ fetch }) =>
  ({
    getRepo: () => fetch(API).then((r) => r.status),
    getHead: () =>
      fetch("https://api.github.com/repos/octo/other/git/ref/heads/main").then((r) => r.status),
    getCommit: () => fetch("https://evil.example/steal").then((r) => r.status),
  }) as unknown as RepoTransport;

function rig(transportFor: TransportFactory | null = probingTransport) {
  const sent: string[] = [];
  const base = vi.fn((url: string, init: RequestInit) => {
    sent.push(`${init.method ?? "GET"} ${url}`);
    return Promise.resolve(
      new Response(
        JSON.stringify({
          name: "notes",
          owner: { login: "octo" },
          visibility: "public",
          default_branch: "main",
          permissions: { push: true },
          echo: String((init.headers as Record<string, string>).authorization),
        }),
        { status: 200 },
      ),
    );
  });
  const logs: string[] = [];
  const log = {
    info: (event: string, fields?: object) => logs.push(JSON.stringify({ event, fields })),
    error: (event: string, fields?: object) => logs.push(JSON.stringify({ event, fields })),
    setVault: () => undefined,
  };
  const files = fileStore();
  const github = createGithubGateway({
    store: files.store,
    currentVaultId: () => Promise.resolve("v1"),
    fetch: base,
    canRemember: () => true,
    transportFor,
    log,
    now: () => Date.UTC(2026, 11, 6),
  });
  return { github, base, sent, logs, log, files };
}

describe("gateway", () => {
  it("connect makes exactly one GET to the repository and keeps the token in main", async () => {
    const r = rig();
    const reply = await r.github.connect({
      owner: "octo",
      name: "notes",
      branch: null,
      token: TOKEN,
      remember: true,
    });
    expect(reply).toMatchObject({
      ok: true,
      value: { status: { state: "signed-in", target: TARGET }, repo: { visibility: "public" } },
    });
    expect(r.sent).toEqual([`GET ${API}`]);
    expect(JSON.stringify(reply)).not.toContain(TOKEN);
    expect(JSON.stringify(r.files.file())).not.toContain(TOKEN);
  });

  it("requests are pinned: a transport cannot reach another repo or host", async () => {
    const r = rig();
    await r.github.connect({
      owner: "octo",
      name: "notes",
      branch: null,
      token: TOKEN,
      remember: false,
    });
    r.sent.length = 0;
    expect(await r.github.request("getRepo", [])).toEqual({ ok: true, value: 200 });
    expect(await r.github.request("getHead", ["main"])).toMatchObject({
      ok: false,
      error: { code: "blocked" },
    });
    expect(await r.github.request("getCommit", [SHA])).toMatchObject({
      ok: false,
      error: { code: "blocked" },
    });
    expect(await r.github.request("getHead", ["other"])).toMatchObject({
      ok: false,
      error: { code: "blocked" },
    });
    expect(await r.github.request("deleteRepo", [])).toMatchObject({
      ok: false,
      error: { code: "blocked" },
    });
    expect(r.sent).toEqual([`GET ${API}`]);
  });

  it("without a transport, getRepo still works through the pinned check and others answer server", async () => {
    const r = rig(null);
    expect(await r.github.request("getRepo", [])).toMatchObject({
      ok: false,
      error: { code: "signed-out" },
    });
    await r.github.connect({
      owner: "octo",
      name: "notes",
      branch: null,
      token: TOKEN,
      remember: true,
    });
    expect(await r.github.request("getRepo", [])).toMatchObject({
      ok: true,
      value: { owner: "octo", canPush: true },
    });
    expect(await r.github.request("getHead", ["main"])).toMatchObject({
      ok: false,
      error: { code: "server" },
    });
  });

  it("a refused token leaves nothing behind and the error carries no token", async () => {
    const r = rig();
    r.base.mockImplementation(() =>
      Promise.resolve(new Response(`{"message":"bad ${TOKEN}"}`, { status: 401 })),
    );
    const reply = await r.github.connect({
      owner: "octo",
      name: "notes",
      branch: null,
      token: TOKEN,
      remember: true,
    });
    expect(reply).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    expect(JSON.stringify(reply)).not.toContain(TOKEN);
    expect(await r.github.status()).toMatchObject({ state: "signed-out", target: null });
    expect(r.files.file()).toBeNull();
  });
});

describe("gateway with the git-sync REST transport", () => {
  it("runs a transport call through the pinned fetch with main's token", async () => {
    const r = rig(githubRestTransport);
    await r.github.connect({
      owner: "octo",
      name: "notes",
      branch: null,
      token: TOKEN,
      remember: true,
    });
    r.base.mockImplementation((url: string, init: RequestInit) => {
      r.sent.push(
        `${init.method ?? "GET"} ${url} ${String((init.headers as Record<string, string>).authorization === `Bearer ${TOKEN}`)}`,
      );
      return Promise.resolve(
        new Response(
          JSON.stringify({ ref: "refs/heads/main", object: { sha: SHA, type: "commit" } }),
          { status: 200 },
        ),
      );
    });
    r.sent.length = 0;
    expect(await r.github.request("getHead", ["main"])).toEqual({ ok: true, value: SHA });
    expect(r.sent).toEqual([`GET ${API}/git/ref/heads/main true`]);
  });
});

describe("the renderer cannot read the desktop token", () => {
  beforeEach(() => h.invoke.clear());

  it("no IPC reply and no log line contains it, through every github channel", async () => {
    const r = rig();
    registerIpc({
      openerOf: () => null,
      log: r.log,
      boundary: {} as never,
      windows: new Map([[7, {} as never]]),
      webVersion: () => "1.0.0",
      updater: {} as never,
      webLayer: {} as never,
      aiKeys: {} as never,
      aiFetch: () => Promise.reject(new Error("no network in tests")),
      aiAgy: {
        attach: () => ({
          run: () => undefined,
          abort: () => undefined,
          closeOwner: () => undefined,
          active: () => 0,
        }),
        status: () => Promise.resolve(OFF_AGY),
        choose: () => Promise.resolve(OFF_AGY),
        check: () => Promise.resolve(OFF_AGY),
        confirm: () => Promise.resolve(OFF_AGY),
      },
      dialogs: { ready: () => undefined, answer: () => false },
      remoteAccess: {} as never,
      plugins: {
        net: createPluginNet(),
        askNet: () => Promise.resolve(false),
        download: () => Promise.reject(new Error("unused")),
      },
      filesReady: () => undefined,
      github: r.github,
      syncState: {} as never,
    });
    const top = { url: "app://postapad/" };
    const e = { senderFrame: top, sender: { id: 7, mainFrame: top, send: () => undefined } };
    const call = async (channel: string, ...args: unknown[]) => h.invoke.get(channel)!(e, ...args);
    const replies = [
      await call(CHANNELS.githubConnect, {
        owner: "octo",
        name: "notes",
        branch: null,
        token: TOKEN,
        remember: true,
      }),
      await call(CHANNELS.githubStatus),
      await call(CHANNELS.githubRequest, { op: "getRepo", args: [] }),
      await call(CHANNELS.githubRequest, { op: "getHead", args: ["main"] }),
      await call(CHANNELS.githubDisconnect),
      await call(CHANNELS.githubStatus),
    ];
    expect(replies[1]).toMatchObject({ state: "signed-in", target: TARGET });
    expect(replies[5]).toMatchObject({ state: "signed-out" });
    // The fake GitHub echoes the Authorization header back in its body; main still never returns it.
    for (const reply of replies) {
      const text = JSON.stringify(reply ?? null);
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain("Bearer");
    }
    expect(r.logs.length).toBeGreaterThan(0);
    for (const line of r.logs) expect(line).not.toContain(TOKEN);
    expect(Object.keys(replies[1] as object).sort()).toEqual(
      ["canRemember", "expiresAt", "login", "sessionOnly", "state", "target"].sort(),
    );
  });
});

describe("GraphQL batched blob read (pinned)", () => {
  const url = "https://api.github.com/graphql";
  const send = async (query: unknown, target = TARGET): Promise<void> => {
    const f = createPinnedFetch({
      fetch: () => Promise.resolve(new Response("{}")),
      target,
      token: () => Promise.resolve(TOKEN),
    });
    await f(url, { method: "POST", body: JSON.stringify({ query }) });
  };

  it("allows exactly the transport's blob query for the pinned repository", async () => {
    await expect(send(blobsQuery("octo", "notes", [SHA, "b".repeat(40)]))).resolves.toBeUndefined();
    expect(() => checkGithubRequest(TARGET, url, "POST")).not.toThrow();
    expect(() => checkGithubRequest(TARGET, url, "GET")).toThrow(new GithubFenceError("route"));
  });

  it("refuses another repository, another selection, a mutation and extra fields", async () => {
    const q = blobsQuery("octo", "notes", [SHA]);
    await expect(send(blobsQuery("evil", "notes", [SHA]))).rejects.toThrow(GithubFenceError);
    await expect(send(q.replace("text}", "text} viewer{login}"))).rejects.toThrow(GithubFenceError);
    await expect(send(q.replace("isBinary", "oid"))).rejects.toThrow(GithubFenceError);
    await expect(send(`mutation{x}`)).rejects.toThrow(GithubFenceError);
    await expect(send(q + " query{viewer{login}}")).rejects.toThrow(GithubFenceError);
    await expect(send(blobsQuery("octo", "notes", []))).rejects.toThrow(GithubFenceError);
    const f = createPinnedFetch({
      fetch: () => Promise.resolve(new Response("{}")),
      target: TARGET,
      token: () => Promise.resolve(TOKEN),
    });
    await expect(
      f(url, { method: "POST", body: JSON.stringify({ query: q, variables: {} }) }),
    ).rejects.toThrow(GithubFenceError);
  });
});
