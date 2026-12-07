// Opt-in live smoke test against a real GitHub repository. Skipped unless both env vars are set; CI never sets
// them. POSTAPAD_GIT_LIVE_REPO is `owner/name` (a private scratch repo, ideally empty), POSTAPAD_GIT_LIVE_TOKEN a
// token with Contents: write on it. Each run syncs its own branch, so reruns do not collide (docs/GIT-SYNC.md).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MemoryBackend, createNoteText, type StorageBackend } from "@postapad/core";
import {
  GitHubTransport,
  createGitSyncEngine,
  runtimeTimeout,
  type AuthProvider,
  type GitHasher,
  type RepoTransport,
  type UpdateRefRequest,
} from "../src/index";
import { memoryStateStore, ulidOf } from "./support/device";

const REPO = process.env.POSTAPAD_GIT_LIVE_REPO ?? "";
const TOKEN = process.env.POSTAPAD_GIT_LIVE_TOKEN ?? "";
const live = REPO.includes("/") && TOKEN !== "";
const [OWNER = "", NAME = ""] = REPO.split("/");
const BRANCH =
  process.env.POSTAPAD_GIT_LIVE_BRANCH ||
  `smoke-${new Date().toISOString().replace(/[^0-9]/g, "")}`;
const CREATED = "2026-12-01T09:00:00+09:00";

const gitHasher: GitHasher = {
  blobSha: (bytes) =>
    Promise.resolve(
      createHash("sha1")
        .update(`blob ${String(bytes.length)}\0`)
        .update(bytes)
        .digest("hex"),
    ),
};

const note = (id: string, body: string): string =>
  createNoteText({ id: id as never, created: CREATED, updated: CREATED }, body);

interface Dev {
  storage: StorageBackend;
  transport: RepoTransport;
  engine: ReturnType<typeof createGitSyncEngine>;
}

function device(
  label: string,
  idStart: number,
  wrap?: (t: RepoTransport) => RepoTransport,
  seen?: string[],
): Dev {
  const auth: AuthProvider = {
    id: "pat",
    status: () => Promise.reject(new Error("unused")),
    getToken: () => Promise.resolve(TOKEN),
    signOut: () => Promise.resolve(),
  };
  const real = new GitHubTransport({
    repo: { owner: OWNER, name: NAME, branch: BRANCH },
    auth,
    fetch: async (url, init) => {
      seen?.push(`${init.method} ${new URL(url).pathname.replace(/^\/repos\/[^/]+\/[^/]+/, "")}`);
      const res = await fetch(url, init as RequestInit);
      return { status: res.status, headers: res.headers, text: () => res.text() };
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    startTimeout: runtimeTimeout,
  });
  const transport = wrap ? wrap(real) : real;
  const storage = new MemoryBackend();
  const store = memoryStateStore({
    v: 1,
    vaultId: `LIVE-${label}`,
    repo: { owner: OWNER, name: NAME, branch: BRANCH },
    auth: "pat",
    connectedAt: 0,
    deviceLabel: label,
    base: null,
    visibility: null,
    publicBarDismissed: false,
    mode: "two-way",
    lastSync: null,
    skippedPaths: [],
  });
  let counter = idStart;
  let tick = 1_000;
  const engine = createGitSyncEngine({
    vaultId: `LIVE-${label}`,
    storage,
    transport,
    state: store,
    hasher: gitHasher,
    lock: { runExclusive: (_n, fn) => fn() },
    clock: { now: () => tick++, isoNow: () => "2026-12-06T14:03:22+09:00" },
    newId: () => ulidOf(counter++),
    flushSaves: () => Promise.resolve(),
  });
  return { storage, transport, engine };
}

async function texts(storage: StorageBackend): Promise<string[]> {
  const out: string[] = [];
  for (const where of ["notes", "trash"] as const) {
    for (const s of await storage.list({ in: where })) {
      out.push(`${where}|${s.group}|${(await storage.read(s.id)).text}`);
    }
  }
  return out.sort();
}

const idA = ulidOf(8001);
const idB = ulidOf(8002);
const idC = ulidOf(8003);

describe.skipIf(!live)("live GitHub smoke test", { timeout: 120_000 }, () => {
  // One shared story: the scenarios build on each other in order, on this run's branch.
  let a: Dev;
  let b: Dev;
  let moved = false;

  it("first push into a repository without this branch (empty repo on the first ever run)", async () => {
    a = device("a", 100);
    expect(await a.transport.getHead(BRANCH)).toBeNull();
    await a.storage.create(note(idA, "# One\n\nl1\nl2\nl3\nl4\n"), { group: "work" });
    await a.storage.create(note(idB, "# Two\n"));
    const r = await a.engine.sync();
    expect(r.error).toBeUndefined();
    expect(r.outcome).toBe("synced");
    expect(r.pushed).not.toBeNull();
    expect(await a.transport.getHead(BRANCH)).toBe(r.pushed);
    expect((await a.engine.sync()).outcome).toBe("up-to-date");
  });

  it("a second device pulls everything on its first sync", async () => {
    b = device("b", 200, (t) => ({
      getRepo: () => t.getRepo(),
      getHead: (x) => t.getHead(x),
      getCommit: (x) => t.getCommit(x),
      compareCommits: (x, y) => t.compareCommits(x, y),
      getTree: (x) => t.getTree(x),
      getBlob: (x) => t.getBlob(x),
      createBlob: (x) => t.createBlob(x),
      createTree: (x) => t.createTree(x),
      createCommit: (x) => t.createCommit(x),
      listPathHistory: (x, y, z) => t.listPathHistory(x, y, z),
      // The first ref update of device b is preceded by a push from device a: GitHub must answer 422.
      updateRef: async (req: UpdateRefRequest) => {
        if (moved && req.expected !== null) {
          moved = false;
          const ra = (await a.storage.list()).find((s) => s.id === idC)!;
          await a.storage.write(idC, note(idC, "# C\n\nfrom a, second\n"), { expectedRev: ra.rev });
          expect((await a.engine.sync()).outcome).toBe("synced");
        }
        return t.updateRef(req);
      },
    }));
    const r = await b.engine.sync();
    expect(r.error).toBeUndefined();
    expect(r.outcome).toBe("synced");
    expect(await texts(b.storage)).toEqual(await texts(a.storage));
  });

  it("concurrent edits: the ref moves between fetch and update, the engine retries (422 path)", async () => {
    await a.storage.create(note(idC, "# C\n\nfrom a\n"));
    await a.engine.sync();
    await b.engine.sync();
    const rb = (await b.storage.list()).find((s) => s.id === idA)!;
    await b.storage.write(idA, note(idA, "# One\n\nl1\nl2\nl3\nL4\n"), { expectedRev: rb.rev });
    moved = true;
    const r = await b.engine.sync();
    expect(moved).toBe(false);
    expect(r.error).toBeUndefined();
    expect(r.outcome).toBe("synced");
    expect(r.rounds).toBeGreaterThanOrEqual(2);
    await a.engine.sync();
    expect(await texts(a.storage)).toEqual(await texts(b.storage));
    expect((await a.storage.read(idC)).text).toContain("second");
    expect((await a.storage.read(idA)).text).toContain("L4");
  });

  it("an overlapping edit becomes a Conflict copy on both devices", async () => {
    const ra = (await a.storage.list()).find((s) => s.id === idB)!;
    const rb = (await b.storage.list()).find((s) => s.id === idB)!;
    await a.storage.write(idB, note(idB, "# Two\n\noat milk\n"), { expectedRev: ra.rev });
    await b.storage.write(idB, note(idB, "# Two\n\nmilk and eggs\n"), { expectedRev: rb.rev });
    await a.engine.sync();
    const r = await b.engine.sync();
    expect(r.error).toBeUndefined();
    expect(r.items.map((i) => i.kind)).toContain("conflict-copy");
    await a.engine.sync();
    expect(await texts(a.storage)).toEqual(await texts(b.storage));
    expect((await texts(a.storage)).join("\n")).toContain("Conflict: Two");
  });

  it("a trash on one device is a trash on the other", async () => {
    await a.storage.trash(idC);
    expect((await a.engine.sync()).error).toBeUndefined();
    expect((await b.engine.sync()).error).toBeUndefined();
    expect((await b.storage.list({ in: "trash" })).map((s) => s.id)).toEqual([idC]);
    expect((await a.engine.sync()).outcome).toBe("up-to-date");
  });

  it("skill files: push, pull, conflict copy on both-side edits, then delete", async () => {
    const NAME = "skills/smoke-skill.md" as const;
    const list = async (st: StorageBackend): Promise<string[]> =>
      (await st.listVaultFiles("skills")).map((f) => `${f.name}|${f.text}`).sort();
    await a.storage.writeVaultFile(NAME, "# Smoke\n\nline one\n", { expectedRev: null });
    expect((await a.engine.sync()).error).toBeUndefined();
    expect((await b.engine.sync()).error).toBeUndefined();
    expect(await list(b.storage)).toEqual([`${NAME}|# Smoke\n\nline one\n`]);

    const ra = await a.storage.readVaultFile(NAME);
    const rb = await b.storage.readVaultFile(NAME);
    await a.storage.writeVaultFile(NAME, "# Smoke\n\nfrom a\n", { expectedRev: ra.rev });
    await b.storage.writeVaultFile(NAME, "# Smoke\n\nfrom b\n", { expectedRev: rb.rev });
    expect((await a.engine.sync()).error).toBeUndefined();
    const r = await b.engine.sync();
    expect(r.error).toBeUndefined();
    expect(r.items.map((i) => i.kind)).toContain("conflict-copy");
    expect((await a.engine.sync()).error).toBeUndefined();
    const both = await list(a.storage);
    expect(both).toHaveLength(2);
    expect(both).toEqual(await list(b.storage));

    for (const f of await a.storage.listVaultFiles("skills")) {
      await a.storage.trashVaultFile(f.name, { expectedRev: f.rev });
    }
    expect((await a.engine.sync()).error).toBeUndefined();
    expect((await b.engine.sync()).error).toBeUndefined();
    expect(await list(b.storage)).toEqual([]);
    expect((await a.engine.sync()).outcome).toBe("up-to-date");
  });

  it("a binary attachment round trips byte for byte", async () => {
    const bytes = new Uint8Array(70_000).map((_, i) => (i * 31 + 7) % 256);
    bytes.set([0, 255, 128, 0], 0);
    await a.storage.putBlob(idA, "pic.png", bytes, { type: "image/png" });
    const ra = await a.engine.sync();
    expect(ra.error).toBeUndefined();
    expect((await b.engine.sync()).error).toBeUndefined();
    const got = await b.storage.getBlob(idA, "pic.png");
    expect(got.length).toBe(bytes.length);
    expect(Buffer.from(got).equals(Buffer.from(bytes))).toBe(true);
    expect((await b.engine.sync()).outcome).toBe("up-to-date");
  });

  it("lists the history of a path, newest first", async () => {
    const head = await a.transport.getHead(BRANCH);
    expect(head).not.toBeNull();
    const commit = await a.transport.getCommit(head!);
    expect(commit.parents.length).toBeGreaterThan(0);
    const tree = await a.transport.getTree(commit.tree);
    const path = tree.entries
      .map((e) => e.path)
      .find((p) => p.endsWith(".md") && p.includes("work/"));
    expect(path).toBeDefined();
    const page = await a.transport.listPathHistory(BRANCH, path!);
    expect(page.commits.length).toBeGreaterThan(1);
    expect(page.commits[0]!.sha).not.toBe(page.commits[1]!.sha);
    expect(await a.transport.compareCommits(page.commits[1]!.sha, head!)).toBe("ahead");
  });

  it("a second device pulls 250 notes; the blobs come through batched GraphQL, byte for byte", async () => {
    const texts250 = new Map<string, string>();
    const bodies = [
      "",
      "line1\r\nline2\r\n",
      "한글 메모\n둘째 줄 \u{1F600}\n",
      "no trailing newline",
    ];
    for (let i = 0; i < 250; i++) {
      const id = ulidOf(9000 + i);
      const text = note(
        id,
        `${bodies[i % bodies.length]!}${i % 5 === 0 ? `# n${String(i)}\n` : ""}`,
      );
      await a.storage.create(text, { group: i % 2 === 0 ? "bulk" : "bulk/sub" });
      texts250.set(id, text);
    }
    expect((await a.engine.sync()).error).toBeUndefined();
    const seen: string[] = [];
    const c = device("c", 300, undefined, seen);
    const r = await c.engine.sync();
    expect(r.error).toBeUndefined();
    expect(r.outcome).toBe("synced");
    const graphql = seen.filter((x) => x === "POST /graphql").length;
    const restBlobs = seen.filter((x) => x.startsWith("GET /git/blobs/")).length;
    console.log(`live: ${String(graphql)} graphql posts, ${String(restBlobs)} REST blob reads`);
    expect(graphql).toBeGreaterThanOrEqual(3);
    expect(restBlobs).toBeLessThan(40);
    for (const [id, text] of texts250) expect((await c.storage.read(id)).text).toBe(text);
    expect((await c.engine.sync()).outcome).toBe("up-to-date");
  });
});
