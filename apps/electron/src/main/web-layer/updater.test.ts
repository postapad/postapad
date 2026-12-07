import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WebLayerState } from "@postapad/core";
import type { WebKey } from "./keys";
import { embeddedSource } from "./source";
import { BlobWriteError, CorruptBlobError, createWebStore } from "./store";
import {
  FEED,
  SHELL_CSP_SHA,
  fakeFeed,
  gzipRoutes,
  makeKey,
  makeRelease,
  releaseRoutes,
  sha,
  signBytes,
  tempDir,
  writeEmbedded,
  type FakeRoute,
} from "./testing";
import { createWebLayerUpdater } from "./updater";

const keyA = makeKey("active");
const keyB = makeKey("standby");
const stranger = makeKey();

const EMBEDDED_FILES = {
  "index.html": "<!doctype html><p>embedded",
  "assets/vendor.js": "vendor code",
  "rust-licenses.txt": "licences",
};

let dir: { path: string; cleanup: () => Promise<void> };
beforeEach(async () => {
  dir = await tempDir();
});
afterEach(async () => {
  await dir.cleanup();
});

interface Setup {
  routes?: Record<string, FakeRoute | FakeRoute[]>;
  keys?: WebKey[];
  embeddedVersion?: string;
  shellApi?: number;
  feed?: string | null;
  parallel?: number;
  onRequest?: (path: string) => void;
  /** Runs inside the flush handshake, before it resolves. */
  onFlush?: () => Promise<void>;
}

async function setup(o: Setup = {}) {
  const root = join(dir.path, `embedded-${o.embeddedVersion ?? "1.0.0"}`);
  await writeEmbedded(root, o.embeddedVersion ?? "1.0.0", EMBEDDED_FILES);
  const store = createWebStore(join(dir.path, "store"));
  const feed = fakeFeed(o.routes ?? {}, o.onRequest);
  const states: WebLayerState[] = [];
  const errors: { event: string; fields?: Record<string, unknown> }[] = [];
  const sleeps: number[] = [];
  const calls = { reloads: 0, flushes: 0 };
  const updater = createWebLayerUpdater({
    store,
    embedded: await embeddedSource(root),
    shell: {
      shellApi: o.shellApi ?? 4,
      cspSha256: SHELL_CSP_SHA,
      keys: o.keys ?? [keyA.web, keyB.web],
    },
    feed: o.feed === undefined ? FEED : o.feed,
    allowLocalFeed: false,
    fetch: feed.fetch,
    log: {
      info: () => undefined,
      error: (event, fields) => {
        errors.push({ event, fields });
      },
    },
    emit: (s) => {
      states.push(s);
    },
    flushWindows: async (onWaiting) => {
      calls.flushes++;
      onWaiting(1);
      await o.onFlush?.();
      onWaiting(0);
    },
    reloadWindows: () => {
      calls.reloads++;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => 42,
    parallel: o.parallel,
  });
  await updater.init();
  const fileRequests = () =>
    feed.requests
      .map((u) => decodeURIComponent(new URL(u).pathname.slice(1)))
      .filter((p) => !p.startsWith("release.json"));
  return { updater, store, feed, states, errors, sleeps, calls, fileRequests };
}

const release = (version = "1.1.0", extra: Parameters<typeof makeRelease>[1] = {}, key = keyA) =>
  makeRelease(key, {
    version,
    files: {
      "index.html": `<!doctype html><p>app ${version}`,
      "assets/app.js": `app ${version}`,
      "assets/vendor.js": "vendor code",
      "sw.js": "worker",
      CNAME: "postapad.isaack.dev",
    },
    notes: [
      { version: "0.9.0", en: "old", ko: "옛" },
      { version: "1.0.0", en: "current", ko: "현재" },
      { version, en: `new ${version}`, ko: `새 ${version}` },
    ],
    ...extra,
  });

async function install(s: Awaited<ReturnType<typeof setup>>, expectedId: string) {
  const checked = await s.updater.check();
  expect(checked.state).toBe("available");
  await s.updater.download();
  expect(s.updater.state().state).toBe("ready");
  await s.updater.apply();
  expect(s.updater.current().id).toBe(expectedId);
}

const stateFile = async () =>
  JSON.parse(await readFile(join(dir.path, "store", "state.json"), "utf8")) as Record<
    string,
    unknown
  >;
const blobNames = () => readdir(join(dir.path, "store", "blobs"));

describe("web-layer updater: check", () => {
  it("offers a good release with the exact download size, then installs and serves it", async () => {
    const r = release();
    const s = await setup({ routes: releaseRoutes(r) });
    expect(s.updater.current().id).toBeNull();
    const st = await s.updater.check();
    const appSize = r.files["assets/app.js"]!.byteLength + r.files["index.html"]!.byteLength;
    expect(st).toMatchObject({
      state: "available",
      version: "1.1.0",
      downloadBytes: appSize,
      downloadFiles: 2,
      running: { id: null, version: "1.0.0", source: "embedded" },
    });
    if (st.state === "available") expect(st.notes.map((n) => n.version)).toEqual(["1.1.0"]);
    expect(s.feed.requests.every((u) => u.startsWith(FEED))).toBe(true);
    expect(
      s.feed.requests.filter((u) => u.includes("release.json")).every((u) => u.endsWith("?t=42")),
    ).toBe(true);
    expect(s.fileRequests()).toEqual([]);

    await s.updater.download();
    expect(s.updater.state()).toMatchObject({ state: "ready", version: "1.1.0" });
    expect(s.fileRequests().sort()).toEqual(["assets/app.js", "index.html"]);
    expect(s.feed.requests.find((u) => u.includes("app.js"))).toMatch(/\?h=[0-9a-f]{16}$/);
    expect(s.states.some((x) => x.state === "downloading")).toBe(true);

    await s.updater.apply();
    expect(s.calls).toEqual({ flushes: 1, reloads: 1 });
    expect(s.states.some((x) => x.state === "applying" && x.waiting === 1)).toBe(true);
    expect(await stateFile()).toMatchObject({
      active: r.id,
      previous: null,
      probation: r.id,
      complete: [r.id],
      floor: { version: "1.1.0" },
    });
    const cur = s.updater.current();
    expect(cur).toMatchObject({ id: r.id, version: "1.1.0" });
    expect((await cur.read("index.html")).toString()).toBe("<!doctype html><p>app 1.1.0");
    expect((await cur.read("release.json")).equals(r.manifestBytes)).toBe(true);
    expect(cur.listed.has("sw.js")).toBe(false);
    expect(s.updater.state().running).toEqual({ id: r.id, version: "1.1.0", source: "downloaded" });
    expect(s.updater.fallbacks().map((f) => f.id)).toEqual([null]);

    await s.updater.booted(r.id);
    expect(s.updater.probation()).toBeNull();
    expect((await stateFile()).probation).toBeNull();
  });

  it("accepts a release signed with key b only", async () => {
    const r = release("1.1.0", {}, keyB);
    const s = await setup({ routes: releaseRoutes(r) });
    expect((await s.updater.check()).state).toBe("available");
  });

  const refusedSignature = async (routes: Record<string, FakeRoute>, keys?: WebKey[]) => {
    const s = await setup({ routes, keys });
    expect(await s.updater.check()).toMatchObject({ state: "error", code: "bad-signature" });
    expect(await blobNames()).toEqual([]);
    expect(await readdir(join(dir.path, "store", "layers"))).toEqual([]);
    await s.updater.download();
    expect(s.fileRequests()).toEqual([]);
  };

  it("refuses a stranger key and writes nothing", async () => {
    await refusedSignature(
      releaseRoutes(release("1.1.0", {}, stranger)) as Record<string, FakeRoute>,
    );
  });

  it("refuses one extra byte in the manifest", async () => {
    const r = release();
    await refusedSignature({
      ...(releaseRoutes(r) as Record<string, FakeRoute>),
      "release.json": { body: Buffer.concat([r.manifestBytes, Buffer.from("\n")]) },
    });
  });

  it("caps the manifest by its decoded bytes, whatever an encoded Content-Length says", async () => {
    const r = release();
    const gz = { "content-encoding": "gzip" };
    // An encoded length above the cap says nothing about the decoded manifest.
    const fine = await setup({
      routes: {
        ...releaseRoutes(r),
        "release.json": { body: r.manifestBytes, headers: { ...gz, "content-length": "99999999" } },
      },
    });
    expect((await fine.updater.check()).state).toBe("available");
    // A small encoded body that decodes past the cap is cut off.
    const block = new Uint8Array(64 * 1024);
    const bomb = await setup({
      routes: {
        ...releaseRoutes(r),
        "release.json": {
          chunks: Array<Uint8Array>(10_000).fill(block),
          headers: { ...gz, "content-length": "300" },
        },
      },
    });
    expect(await bomb.updater.check()).toMatchObject({ state: "error", code: "too-large" });
    expect(bomb.feed.cancelled).toContain("release.json");
    expect(bomb.feed.reads.get("release.json")).toBeLessThanOrEqual(33);
  });

  it("is disabled and requests nothing when no key is embedded", async () => {
    const s = await setup({ routes: releaseRoutes(release()), keys: [] });
    expect(s.updater.state().state).toBe("disabled");
    expect((await s.updater.check()).state).toBe("disabled");
    await s.updater.download();
    expect(s.feed.requests).toEqual([]);
  });

  it("fetches both files once more when the signature matches no key (deploy in progress)", async () => {
    const old = release("1.0.5");
    const r = release();
    const s = await setup({
      routes: {
        ...releaseRoutes(r),
        "release.json.sig": [{ body: old.sigBytes }, { body: r.sigBytes }],
      },
    });
    expect((await s.updater.check()).state).toBe("available");
    const manifestRequests = () =>
      s.feed.requests.filter((u) => new URL(u).pathname === "/release.json").length;
    expect(manifestRequests()).toBe(2);

    const bad = await setup({ routes: releaseRoutes(release("1.1.0", {}, stranger)) });
    expect(await bad.updater.check()).toMatchObject({ state: "error", code: "bad-signature" });
    expect(
      bad.feed.requests.filter((u) => new URL(u).pathname === "/release.json.sig"),
    ).toHaveLength(2);
  });

  it("treats a missing signature as an unsigned deploy: up to date, not an error", async () => {
    const r = release();
    const s = await setup({ routes: { ...releaseRoutes(r), "release.json.sig": { status: 404 } } });
    expect((await s.updater.check()).state).toBe("none");
  });

  it("refuses a valid signature over an invalid manifest", async () => {
    const bytes = Buffer.from(JSON.stringify({ schema: 2, app: "postapad" }));
    const s = await setup({
      routes: {
        "release.json": { body: bytes },
        "release.json.sig": { body: signBytes(bytes, keyA) },
      },
    });
    expect(await s.updater.check()).toMatchObject({ state: "error", code: "bad-manifest" });
  });

  it("refuses downgrade, same version and failed releases", async () => {
    const older = await setup({ routes: releaseRoutes(release("0.9.0")) });
    expect((await older.updater.check()).state).toBe("none");
    const same = await setup({ routes: releaseRoutes(release("1.0.0")) });
    expect((await same.updater.check()).state).toBe("none");
    const r = release();
    const failed = await setup({ routes: releaseRoutes(r) });
    await failed.store.writeState({ ...failed.store.state(), failed: [r.id] });
    expect((await failed.updater.check()).state).toBe("none");
    expect(failed.fileRequests()).toEqual([]);
  });

  it("needs the installer for a higher minShell, another CSP or an unknown extension", async () => {
    const cases = [
      release("1.1.0", { minShell: 5 }),
      release("1.1.0", { cspSha256: sha("other csp") }),
      release("1.1.0", { files: { "index.html": "i", "tool.exe": "x" } }),
    ];
    for (const r of cases) {
      const s = await setup({ routes: releaseRoutes(r) });
      const st = await s.updater.check();
      expect(st).toMatchObject({ state: "needs-shell", version: "1.1.0" });
      await s.updater.download();
      expect(s.fileRequests()).toEqual([]);
    }
    const s = await setup({ routes: releaseRoutes(release("1.1.0", { minShell: 5 })) });
    expect(await s.updater.check()).toMatchObject({ minShell: 5 });
  });

  it("retries network errors with backoff, then reports offline", async () => {
    const r = release();
    const flaky = await setup({
      routes: {
        ...releaseRoutes(r),
        "release.json": [{ fail: true }, { status: 503 }, { body: r.manifestBytes }],
      },
    });
    expect((await flaky.updater.check()).state).toBe("available");
    expect(flaky.sleeps).toEqual([1000, 2000]);
    const down = await setup({ routes: { ...releaseRoutes(r), "release.json": { fail: true } } });
    expect(await down.updater.check()).toMatchObject({ state: "error", code: "offline" });
    const big = await setup({
      routes: { ...releaseRoutes(r), "release.json.sig": { body: Buffer.alloc(5000, 32) } },
    });
    expect(await big.updater.check()).toMatchObject({ state: "error", code: "too-large" });
  });

  it("makes no request when disabled and refuses a foreign feed", async () => {
    const off = await setup({ feed: null });
    expect((await off.updater.check()).state).toBe("disabled");
    expect(off.feed.requests).toEqual([]);
    const foreign = await setup({ feed: "https://example.com/" });
    expect(await foreign.updater.check()).toMatchObject({ state: "error", code: "feed-refused" });
    expect(foreign.feed.requests).toEqual([]);
  });
});

describe("web-layer updater: download", () => {
  it("retries a hash mismatch once, then succeeds", async () => {
    const r = release();
    const s = await setup({
      routes: {
        ...releaseRoutes(r),
        "assets/app.js": [{ body: Buffer.from("app 1.1.X") }, { body: r.files["assets/app.js"] }],
      },
    });
    await install(s, r.id);
    expect(s.fileRequests().filter((p) => p === "assets/app.js")).toHaveLength(2);
  });

  it("reports hash-mismatch after the retry and switches nothing", async () => {
    const r = release();
    const s = await setup({
      routes: { ...releaseRoutes(r), "assets/app.js": { body: Buffer.from("app 1.1.X") } },
    });
    await s.updater.check();
    await s.updater.download();
    expect(s.updater.state()).toMatchObject({ state: "error", code: "hash-mismatch" });
    expect(await blobNames()).not.toContain(sha(r.files["assets/app.js"]!));
    expect(await readdir(join(dir.path, "store", "tmp"))).toEqual([]);
    await s.updater.apply();
    expect(s.updater.current().id).toBeNull();
    expect(s.calls.reloads).toBe(0);
  });

  it("aborts a body larger than the signed size", async () => {
    const r = release();
    const app = r.files["assets/app.js"]!;
    const s = await setup({
      routes: {
        ...releaseRoutes(r),
        "assets/app.js": { chunks: [app, Buffer.from("more"), Buffer.from("x")] },
      },
    });
    await s.updater.check();
    await s.updater.download();
    expect(s.updater.state()).toMatchObject({ state: "error", code: "hash-mismatch" });
    expect(s.feed.cancelled).toContain("assets/app.js");
    expect(await blobNames()).not.toContain(sha(app));
    const announced = await setup({
      routes: {
        ...releaseRoutes(r),
        "assets/app.js": { body: Buffer.concat([app, app]), contentLength: true },
      },
    });
    await announced.updater.check();
    await announced.updater.download();
    expect(announced.updater.state()).toMatchObject({ state: "error", code: "hash-mismatch" });
  });

  it("downloads gzip-encoded files whose Content-Length counts the compressed bytes", async () => {
    // Like GitHub Pages: text files come gzip-encoded, fetch hands over the decoded bytes and Content-Length
    // keeps the compressed size (smaller for a large file, larger for a tiny one).
    const big = `export const text = "${"postapad ".repeat(8000)}";\n`;
    const r = release("1.1.0", {
      files: {
        "index.html": "<!doctype html><p>app 1.1.0",
        "assets/app.js": big,
        "assets/vendor.js": "vendor code",
      },
    });
    const routes = gzipRoutes(releaseRoutes(r));
    const announced = (p: string) => Number((routes[p] as FakeRoute).headers?.["content-length"]);
    expect(announced("assets/app.js")).toBeLessThan(r.files["assets/app.js"]!.byteLength);
    expect(announced("index.html")).toBeGreaterThan(r.files["index.html"]!.byteLength);
    const s = await setup({ routes });
    await install(s, r.id);
    expect((await s.updater.current().read("assets/app.js")).toString()).toBe(big);
    expect(s.fileRequests().sort()).toEqual(["assets/app.js", "index.html"]);
  });

  it("stops reading an encoded body as soon as it decodes past the signed size", async () => {
    // A small compressed body can decode to far more (a decompression bomb): the decoded bytes are counted.
    const r = release();
    const app = r.files["assets/app.js"]!;
    const block = new Uint8Array(64 * 1024);
    const s = await setup({
      routes: {
        ...releaseRoutes(r),
        "assets/app.js": {
          chunks: [app, ...Array<Uint8Array>(10_000).fill(block)],
          headers: { "content-encoding": "gzip", "content-length": "40" },
        },
      },
    });
    await s.updater.check();
    await s.updater.download();
    expect(s.updater.state()).toMatchObject({ state: "error", code: "hash-mismatch" });
    expect(s.feed.cancelled).toContain("assets/app.js");
    // Two attempts (one retry), each cut off at the first chunk past the size.
    expect(s.feed.reads.get("assets/app.js")).toBe(4);
    expect(await blobNames()).not.toContain(sha(app));
    expect(await readdir(join(dir.path, "store", "tmp"))).toEqual([]);
  });

  it("keeps finished blobs on cancel and resumes after a restart with only the rest", async () => {
    const r = release("1.1.0", {
      files: { "index.html": "index 1.1.0", "assets/app.js": "app 1.1.0", "z.js": "late file" },
    });
    let cancel: (() => void) | null = null;
    const s = await setup({
      routes: { ...releaseRoutes(r), "z.js": { hang: true } },
      parallel: 1,
      onRequest: (p) => {
        if (p === "z.js") cancel?.();
      },
    });
    cancel = () => void s.updater.cancel();
    await s.updater.check();
    await s.updater.download();
    expect(s.updater.state()).toMatchObject({
      state: "available",
      downloadFiles: 1,
      downloadBytes: Buffer.byteLength("late file"),
    });
    expect(await blobNames()).toEqual(
      expect.arrayContaining([sha("index 1.1.0"), sha("app 1.1.0")]),
    );

    // Restart: a new store and updater on the same folder.
    const again = await setup({ routes: releaseRoutes(r) });
    expect(await again.updater.check()).toMatchObject({ state: "available", downloadFiles: 1 });
    await again.updater.download();
    expect(again.fileRequests()).toEqual(["z.js"]);
    await again.updater.apply();
    expect(again.updater.current().id).toBe(r.id);
  });

  it("cancels a download that still waits in the queue: it never starts", async () => {
    const r = release();
    const s = await setup({ routes: releaseRoutes(r) });
    expect((await s.updater.check()).state).toBe("available");
    // Hold the queue with an operation that waits on a gate.
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const gc = s.store.gc.bind(s.store);
    s.store.gc = async (keep) => {
      await gate;
      return gc(keep);
    };
    const held = s.updater.init();
    const download = s.updater.download();
    expect(s.updater.state().state).toBe("downloading");
    await s.updater.cancel();
    open();
    await held;
    await download;
    expect(s.updater.state()).toMatchObject({ state: "available", downloadFiles: 2 });
    expect(s.fileRequests()).toEqual([]);
    // A later Download works as usual.
    await s.updater.download();
    expect(s.updater.state().state).toBe("ready");
  });

  it("copies files the embedded layer already has instead of downloading them", async () => {
    const r = release();
    const s = await setup({ routes: releaseRoutes(r) });
    await install(s, r.id);
    expect(s.fileRequests()).not.toContain("assets/vendor.js");
    expect(await blobNames()).toContain(sha("vendor code"));
    expect((await s.updater.current().read("assets/vendor.js")).toString()).toBe("vendor code");
  });

  it("reports a full disk without switching", async () => {
    const r = release();
    const s = await setup({ routes: releaseRoutes(r) });
    await s.updater.check();
    s.store.putBlob = () => Promise.reject(new BlobWriteError("disk"));
    await s.updater.download();
    expect(s.updater.state()).toMatchObject({ state: "error", code: "disk" });
    expect(s.updater.current().id).toBeNull();
  });
});

describe("web-layer updater: selection, rollback and gc", () => {
  it("serves the newer of embedded and stored after a restart", async () => {
    const r = release();
    const first = await setup({ routes: releaseRoutes(r) });
    await install(first, r.id);
    await first.updater.booted(r.id);

    const restart = await setup({});
    expect(restart.updater.current().id).toBe(r.id);

    const equal = await setup({ embeddedVersion: "1.1.0" });
    expect(equal.updater.current().id).toBeNull();

    // A new installer with a newer embedded layer wins; the floor rises and the old layer is dropped.
    const newer = await setup({ embeddedVersion: "1.2.0" });
    expect(newer.updater.current()).toMatchObject({ id: null, version: "1.2.0" });
    expect(await stateFile()).toMatchObject({ active: null, floor: { version: "1.2.0" } });
    expect(await newer.store.layerIds()).toEqual([]);
  });

  it("falls back to embedded when a stored blob is corrupt on read or missing at start", async () => {
    const r = release();
    const s = await setup({ routes: releaseRoutes(r) });
    await install(s, r.id);
    await s.updater.booted(r.id);
    const appSha = sha(r.files["assets/app.js"]!);
    await writeFile(join(dir.path, "store", "blobs", appSha), "app 1.1.X");
    await expect(s.updater.current().read("assets/app.js")).rejects.toBeInstanceOf(
      CorruptBlobError,
    );
    await s.updater.corrupt(r.id);
    expect(s.updater.current().id).toBeNull();
    expect(s.updater.state().rolledBack).toEqual({ from: "1.1.0", to: "1.0.0" });
    expect(s.calls).toEqual({ flushes: 2, reloads: 2 });
    expect((await stateFile()).failed).toEqual([r.id]);
    expect((await s.updater.check()).state).toBe("none");

    const t = release("1.2.0");
    const other = await setup({ routes: releaseRoutes(t) });
    await install(other, t.id);
    await writeFile(join(dir.path, "store", "blobs", sha(t.files["index.html"]!)), "short");
    const restart = await setup({});
    expect(restart.updater.current().id).toBeNull();
    expect(
      restart.errors.some(
        (e) => e.event === "web-layer-invalid" && e.fields?.rule === "blob-missing",
      ),
    ).toBe(true);
  });

  it("rolls back a layer that failed its first boot, never one that booted", async () => {
    const r = release();
    const s = await setup({ routes: releaseRoutes(r) });
    await install(s, r.id);
    await s.updater.bootFailed(r.id);
    expect(s.updater.current().id).toBeNull();
    expect(s.updater.state().rolledBack).toEqual({ from: "1.1.0", to: "1.0.0" });
    expect(await stateFile()).toMatchObject({ active: null, probation: null, failed: [r.id] });
    expect((await s.updater.check()).state).toBe("none");
    // Until the reload, pages still on the failed layer can load its lazy chunks.
    expect(s.updater.fallbacks().map((f) => f.id)).toEqual([r.id]);

    const t = release("1.2.0");
    const ok = await setup({ routes: releaseRoutes(t) });
    await install(ok, t.id);
    await ok.updater.booted(t.id);
    await ok.updater.bootFailed(t.id); // late failure after a boot: ignored
    expect(ok.updater.current().id).toBe(t.id);
  });

  it("rolls back like an apply: windows save first while the failed layer still serves", async () => {
    const r = release();
    const seen: { served: string | null; active: unknown; reloads: number }[] = [];
    let s: Awaited<ReturnType<typeof setup>> | null = null;
    let watch = false;
    s = await setup({
      routes: releaseRoutes(r),
      onFlush: async () => {
        if (!watch || !s) return;
        seen.push({
          served: s.updater.current().id,
          active: (await stateFile()).active,
          reloads: s.calls.reloads,
        });
      },
    });
    await install(s, r.id);
    watch = true;
    await s.updater.bootFailed(r.id);
    expect(seen).toEqual([{ served: r.id, active: r.id, reloads: 1 }]);
    expect(s.calls).toEqual({ flushes: 2, reloads: 2 });
    expect(s.updater.current().id).toBeNull();
    expect((await stateFile()).active).toBeNull();
  });

  it("rolls back to the previous stored layer when it is still valid", async () => {
    const r1 = release("1.1.0");
    const r2 = release("1.2.0");
    const s = await setup({ routes: releaseRoutes(r1) });
    await install(s, r1.id);
    await s.updater.booted(r1.id);
    const s2 = await setup({ routes: releaseRoutes(r2) });
    await install(s2, r2.id);
    expect(await stateFile()).toMatchObject({ previous: r1.id, active: r2.id });
    await s2.updater.bootFailed(r2.id);
    expect(s2.updater.current().id).toBe(r1.id);
    expect(s2.updater.state().rolledBack).toEqual({ from: "1.2.0", to: "1.1.0" });
  });

  it("gc keeps active, previous and a resumable newer layer", async () => {
    const r1 = release("1.1.0");
    const r2 = release("1.2.0");
    const r3 = release("1.3.0", { files: { "index.html": "i 1.3.0", "z.js": "late 1.3.0" } });
    const stale = release("1.0.5", { files: { "index.html": "stale only" } });
    const s1 = await setup({ routes: releaseRoutes(r1) });
    await install(s1, r1.id);
    await s1.updater.booted(r1.id);
    const s2 = await setup({ routes: releaseRoutes(r2) });
    await install(s2, r2.id);
    await s2.store.putLayer(stale.id, { manifest: stale.manifestBytes, sig: stale.sigBytes });
    await s2.store.putBlob(sha("stale only"), Buffer.byteLength("stale only"), [
      stale.files["index.html"]!,
    ]);

    // A newer release partly downloaded (z.js fails) before the first boot of r2 confirms.
    const routes3 = { ...releaseRoutes(r3), "z.js": { status: 404 } };
    const s3 = await setup({ routes: routes3, parallel: 1 });
    await s3.updater.check();
    await s3.updater.download();
    expect(s3.updater.state()).toMatchObject({ state: "error", code: "http" });
    await s3.updater.booted(r2.id);

    expect((await s3.store.layerIds()).sort()).toEqual([r1.id, r2.id, r3.id].sort());
    const blobs = await blobNames();
    expect(blobs).toContain(sha("i 1.3.0"));
    expect(blobs).toContain(sha(r1.files["index.html"]!));
    expect(blobs).not.toContain(sha("stale only"));
  });
});
