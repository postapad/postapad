import { describe, expect, it } from "vitest";
import {
  GitHubTransport,
  type AuthProvider,
  type GitHubTransportDeps,
  type GitSyncErrorInfo,
  type RequestTimeout,
} from "../src/index";
import { FakeGitHub } from "./support/fake-github";

const TOKEN = "ghp_faketoken";

function setup(fake = new FakeGitHub(), extra: Partial<GitHubTransportDeps> = {}, token = TOKEN) {
  const sleeps: number[] = [];
  const state = { expireNow: false };
  const auth: AuthProvider = {
    id: "pat",
    status: () => Promise.reject(new Error("unused")),
    getToken: () => Promise.resolve(token),
    signOut: () => Promise.resolve(),
  };
  const transport = new GitHubTransport({
    repo: { owner: fake.owner, name: fake.name, branch: "main" },
    auth,
    fetch: fake.fetch,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    startTimeout: (): RequestTimeout => ({
      expired: state.expireNow ? Promise.resolve() : new Promise<void>(() => undefined),
      cancel: () => undefined,
    }),
    now: () => 1_000_000,
    ...extra,
  });
  return { fake, transport, sleeps, state };
}

async function fails(p: Promise<unknown>): Promise<GitSyncErrorInfo> {
  try {
    await p;
  } catch (e) {
    return e as GitSyncErrorInfo;
  }
  throw new Error("expected a rejection");
}

describe("GitHubTransport reads", () => {
  it("reads repo, head, commit, tree, blob", async () => {
    const { fake, transport } = setup();
    const head = fake.seed({ "a.md": "hello", "dir/b.md": "héllo" });
    expect(await transport.getRepo()).toEqual({
      owner: "alice",
      name: "notes",
      visibility: "private",
      defaultBranch: "main",
      canPush: true,
    });
    expect(await transport.getHead("main")).toBe(head);
    const commit = await transport.getCommit(head);
    expect(commit.parents).toEqual([]);
    expect(commit.message).toBe("seed");
    const tree = await transport.getTree(commit.tree);
    expect(tree.entries.map((e) => e.path)).toEqual(["a.md", "dir/b.md"]);
    const bytes = await transport.getBlob(tree.entries[1]!.sha);
    expect(new TextDecoder().decode(bytes)).toBe("héllo");
  });

  it("compares commits in one request", async () => {
    const { fake, transport } = setup();
    const c1 = fake.seed({ "a.md": "1" });
    const c2 = fake.seed({ "a.md": "2" });
    const other = fake.seedOrphan({ "a.md": "3" });
    expect(await transport.compareCommits(c1, c2)).toBe("ahead");
    expect(await transport.compareCommits(c2, c2)).toBe("identical");
    expect(await transport.compareCommits(c2, c1)).toBe("behind");
    expect(await transport.compareCommits(c1, other)).toBe("diverged");
    expect(await transport.compareCommits("f".repeat(40), other)).toBe("diverged");
  });

  it("returns null head for a missing branch and rejects a truncated tree", async () => {
    const { fake, transport } = setup(new FakeGitHub({ treeLimit: 1 }));
    expect(await transport.getHead("main")).toBeNull();
    const head = fake.seed({ "a.md": "1", "b.md": "2" });
    const commit = await transport.getCommit(head);
    expect((await fails(transport.getTree(commit.tree))).code).toBe("invalid-response");
  });

  it("pages path history", async () => {
    const { fake, transport } = setup(new FakeGitHub(), { limits: { historyPageSize: 2 } });
    fake.seed({ "a.md": "1" });
    fake.seed({ "a.md": "2" });
    fake.seed({ "a.md": "3" });
    fake.seed({ "other.md": "x", "a.md": "3" });
    const first = await transport.listPathHistory("main", "a.md");
    expect(first.commits).toHaveLength(2);
    expect(first.next).toBe("2");
    const second = await transport.listPathHistory("main", "a.md", first.next);
    expect(second.commits).toHaveLength(1);
    expect(second.next).toBeNull();
  });
});

describe("GitHubTransport push", () => {
  it("pushes to an empty repo, then fast-forwards", async () => {
    const { fake, transport } = setup();
    const blob = await transport.createBlob(new Uint8Array([0, 1, 2, 255]));
    const tree = await transport.createTree({
      baseTree: null,
      changes: [
        { path: "a.md", mode: "100644", text: "one" },
        { path: "attachments/x.bin", mode: "100644", sha: blob },
      ],
    });
    const c1 = await transport.createCommit({ message: "m1", tree, parents: [] });
    expect(await transport.updateRef({ branch: "main", sha: c1, expected: null })).toEqual({
      ok: true,
    });
    expect(fake.head()).toBe(c1);

    const tree2 = await transport.createTree({
      baseTree: tree,
      changes: [
        { path: "a.md", mode: "100644", text: "two" },
        { path: "attachments/x.bin", delete: true },
      ],
    });
    const c2 = await transport.createCommit({ message: "m2", tree: tree2, parents: [c1] });
    expect(await transport.updateRef({ branch: "main", sha: c2, expected: c1 })).toEqual({
      ok: true,
    });
    expect(fake.files()).toEqual({ "a.md": "two" });
  });

  it("reports remote-moved when the branch moved", async () => {
    const { fake, transport } = setup();
    const c0 = fake.seed({ "a.md": "0" });
    const tree = await transport.createTree({
      baseTree: (await transport.getCommit(c0)).tree,
      changes: [{ path: "b.md", mode: "100644", text: "mine" }],
    });
    const mine = await transport.createCommit({ message: "m", tree, parents: [c0] });
    fake.seed({ "a.md": "0", "c.md": "theirs" }); // someone else pushed
    expect(await transport.updateRef({ branch: "main", sha: mine, expected: c0 })).toEqual({
      ok: false,
      reason: "remote-moved",
    });
    expect(Object.keys(fake.files()).sort()).toEqual(["a.md", "c.md"]);
  });

  it("reports remote-moved when the first commit races", async () => {
    const { fake, transport } = setup();
    const tree = await transport.createTree({
      baseTree: null,
      changes: [{ path: "a.md", mode: "100644", text: "x" }],
    });
    const c = await transport.createCommit({ message: "m", tree, parents: [] });
    fake.seed({ "z.md": "z" });
    expect(await transport.updateRef({ branch: "main", sha: c, expected: null })).toEqual({
      ok: false,
      reason: "remote-moved",
    });
  });

  it("splits a large tree into chained requests", async () => {
    const { fake, transport } = setup(new FakeGitHub(), { limits: { chunkFiles: 3 } });
    const changes = Array.from({ length: 7 }, (_, i) => ({
      path: `n${String(i)}.md`,
      mode: "100644" as const,
      text: `t${String(i)}`,
    }));
    const tree = await transport.createTree({ baseTree: null, changes });
    expect(fake.count("POST ")).toBe(3);
    const commit = await transport.createCommit({ message: "m", tree, parents: [] });
    await transport.updateRef({ branch: "main", sha: commit, expected: null });
    expect(Object.keys(fake.files())).toHaveLength(7);
    const bodies = fake.requests
      .filter((r) => r.url.endsWith("/git/trees"))
      .map((r) => JSON.parse(r.body!) as Record<string, unknown>);
    expect(bodies[0]!.base_tree).toBeUndefined();
    expect(bodies[1]!.base_tree).toBeDefined();
  });

  it("splits by bytes", async () => {
    const { fake, transport } = setup(new FakeGitHub(), { limits: { chunkBytes: 100 } });
    const changes = ["a", "b", "c"].map((p) => ({
      path: `${p}.md`,
      mode: "100644" as const,
      text: "x".repeat(60),
    }));
    await transport.createTree({ baseTree: null, changes });
    expect(fake.count("POST /git/trees")).toBe(3);
  });

  it("resumes an interrupted chunked upload", async () => {
    const f2 = new FakeGitHub();

    const changes = Array.from({ length: 6 }, (_, i) => ({
      path: `n${String(i)}.md`,
      mode: "100644" as const,
      text: String(i),
    }));
    // fail on the 2nd of 3 requests
    let n = 0;
    const flaky = setup(f2, {
      limits: { chunkFiles: 2, maxAttempts: 1 },
      fetch: (u, i) =>
        u.endsWith("/git/trees") && ++n === 2 ? Promise.reject(new Error("reset")) : f2.fetch(u, i),
    }).transport;
    expect((await fails(flaky.createTree({ baseTree: null, changes }))).code).toBe("network");
    const before2 = f2.count("POST /git/trees");
    await flaky.createTree({ baseTree: null, changes });
    expect(f2.count("POST /git/trees") - before2).toBe(2); // chunk 1 was kept; chunks 2 and 3 sent
  });
});

describe("retries and backoff", () => {
  it("retries 5xx with doubling delays then succeeds", async () => {
    const { fake, transport, sleeps } = setup();
    const head = fake.seed({ "a.md": "1" });
    fake.faults.push({ match: "GET /git/ref/", status: 502, times: 2 });
    expect(await transport.getHead("main")).toBe(head);
    expect(sleeps).toEqual([1000, 2000]);
  });

  it("gives up with `server` after the attempts", async () => {
    const { fake, transport, sleeps } = setup();
    fake.faults.push({ match: "GET ", status: 503, times: 10 });
    const e = await fails(transport.getRepo());
    expect(e).toMatchObject({ code: "server", status: 503 });
    expect(sleeps).toHaveLength(3);
  });

  it("retries a network failure of a read", async () => {
    const { fake, transport, sleeps } = setup();
    fake.faults.push({ match: "GET ", networkError: true, times: 1 });
    await transport.getRepo();
    expect(sleeps).toEqual([1000]);
  });

  it("honours Retry-After on a secondary rate limit", async () => {
    const { fake, transport, sleeps } = setup();
    fake.faults.push({
      match: "POST /git/blobs",
      status: 403,
      headers: { "Retry-After": "7" },
      body: { message: "secondary rate limit" },
    });
    await transport.createBlob(new Uint8Array([1]));
    expect(sleeps).toEqual([7000]);
  });

  it("honours x-ratelimit-reset and fails fast when the wait is too long", async () => {
    const { fake, transport, sleeps } = setup();
    fake.faults.push({
      match: "GET ",
      status: 429,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1030" },
    });
    await transport.getRepo();
    expect(sleeps).toEqual([30_000]);
    fake.faults.push({
      match: "GET ",
      status: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "9999" },
    });
    const e = await fails(transport.getRepo());
    expect(e).toMatchObject({ code: "rate-limited", retryAfterMs: 8_999_000 - 0 });
    expect(sleeps).toHaveLength(1);
  });

  it("does not repeat a write that timed out, but repeats a timed-out read", async () => {
    const { fake, transport, state, sleeps } = setup();
    fake.faults.push({ match: "POST /git/commits", hang: true, times: 5 });
    state.expireNow = true;
    expect(
      (await fails(transport.createCommit({ message: "m", tree: "0".repeat(40), parents: [] })))
        .code,
    ).toBe("timeout");
    expect(fake.count("POST /git/commits")).toBe(1);
    fake.faults.push({ match: "GET ", hang: true, times: 5 });
    expect((await fails(transport.getRepo())).code).toBe("timeout");
    expect(sleeps).toHaveLength(3);
  });

  it("does not repeat creating the first ref after a network failure", async () => {
    const { fake, transport } = setup();
    fake.faults.push({ match: "POST /git/refs", networkError: true, times: 3 });
    expect(
      (await fails(transport.updateRef({ branch: "main", sha: "0".repeat(40), expected: null })))
        .code,
    ).toBe("network");
    expect(fake.count("POST /git/refs")).toBe(1);
  });
});

describe("status mapping and token hygiene", () => {
  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "not-found"],
    [413, "too-large"],
  ])("maps %i to %s", async (status, code) => {
    const { fake, transport } = setup();
    fake.faults.push({ match: "GET ", status });
    expect(await fails(transport.getRepo())).toMatchObject({ code, status });
  });

  it("maps a rejected token and a read-only token", async () => {
    const { transport } = setup(new FakeGitHub(), {}, "ghp_wrong");
    expect((await fails(transport.getRepo())).code).toBe("unauthorized");
    const ro = setup(new FakeGitHub({ canPush: false }));
    expect((await ro.transport.getRepo()).canPush).toBe(false);
    expect((await fails(ro.transport.createBlob(new Uint8Array([1])))).code).toBe("forbidden");
  });

  it("rejects another repository and bad shapes", async () => {
    const fake = new FakeGitHub();
    const other = setup(fake, { repo: { owner: "bob", name: "x", branch: "main" } });
    expect((await fails(other.transport.getRepo())).code).toBe("not-found");
    fake.faults.push({ match: "GET ", status: 200, body: { nope: 1 } });
    expect((await fails(setup(fake).transport.getRepo())).code).toBe("invalid-response");
  });

  it("sends the token in a header only, never in URLs or error messages", async () => {
    const fake = new FakeGitHub();
    const { transport } = setup(fake);
    fake.faults.push({ match: "GET ", networkError: true, times: 9 });
    const e1 = await fails(transport.getRepo());
    fake.faults.length = 0;
    fake.faults.push({ match: "GET ", status: 500, body: { message: `leak ${TOKEN}` }, times: 9 });
    const e2 = await fails(transport.getRepo());
    fake.faults.length = 0;
    await transport.getRepo();
    await transport.getHead("main");
    for (const e of [e1, e2]) expect(`${e.message} ${JSON.stringify(e)}`).not.toContain(TOKEN);
    for (const r of fake.requests) {
      expect(r.url).not.toContain(TOKEN);
      expect(r.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    }
  });

  it("passes auth provider failures through", async () => {
    const { transport } = setup(new FakeGitHub(), {
      auth: {
        id: "pat",
        status: () => Promise.reject(new Error("unused")),
        getToken: () =>
          Promise.reject(Object.assign(new Error("No token"), { code: "signed-out" })),
        signOut: () => Promise.resolve(),
      },
    });
    expect((await fails(transport.getRepo())).code).toBe("signed-out");
  });
});

describe("GitHubTransport on a repository without commits (real GitHub answers)", () => {
  it("answers 409 to blob and tree creation until a first commit exists; the transport makes it and repeats", async () => {
    let initialized = false;
    const calls: string[] = [];
    const json = (status: number, body: object) =>
      Promise.resolve({
        status,
        headers: { get: () => null },
        text: () => Promise.resolve(JSON.stringify(body)),
      });
    const sha = "a".repeat(40);
    const { transport } = setup(new FakeGitHub(), {
      fetch: (url, init) => {
        const path = url.replace(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+/, "");
        calls.push(`${init.method} ${path}`);
        if (init.method === "PUT" && path === "/contents/.gitkeep") {
          initialized = true;
          return json(201, { content: {} });
        }
        if (!initialized) return json(409, { message: "Git Repository is empty.", status: "409" });
        return json(201, { sha });
      },
    });
    expect(await transport.createBlob(new Uint8Array([1]))).toBe(sha);
    expect(calls).toEqual(["POST /git/blobs", "PUT /contents/.gitkeep", "POST /git/blobs"]);
    expect(
      await transport.createTree({
        baseTree: null,
        changes: [{ path: "a.md", mode: "100644", text: "x" }],
      }),
    ).toBe(sha);
    expect(calls.at(-1)).toBe("POST /git/trees");
  });

  it("continues when the bootstrap loses a race (409 or 422 from the contents API)", async () => {
    for (const lost of [409, 422]) {
      let created = false;
      const json = (status: number, body: object) =>
        Promise.resolve({
          status,
          headers: { get: () => null },
          text: () => Promise.resolve(JSON.stringify(body)),
        });
      const { transport } = setup(new FakeGitHub(), {
        fetch: (url, init) => {
          if (init.method === "PUT") return json(lost, { message: "reference conflict" });
          if (!created) {
            created = true; // the other device's commit lands after the first refusal
            return json(409, { message: "Git Repository is empty." });
          }
          return json(201, { sha: "b".repeat(40) });
        },
      });
      expect(await transport.createBlob(new Uint8Array([1]))).toBe("b".repeat(40));
    }
  });

  it("keeps other 409 answers as errors", async () => {
    const { transport } = setup(new FakeGitHub(), {
      fetch: () =>
        Promise.resolve({
          status: 409,
          headers: { get: () => null },
          text: () => Promise.resolve('{"message":"Conflict"}'),
        }),
    });
    expect((await fails(transport.createBlob(new Uint8Array([1])))).code).toBe("invalid-response");
  });
});
