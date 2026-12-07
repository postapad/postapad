// The shell integration of a downloaded layer, without Electron: the app:// serving of the chosen layer, the flush
// handshake of a switch, and the boot watchdog, on the real updater and store with test keys and a fake feed.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serveLayered, type ServedResponse } from "../routing";
import { createReloadCoordinator } from "./coordinator";
import { embeddedSource, type LayerSource } from "./source";
import { CorruptBlobError, createWebStore } from "./store";
import {
  FEED,
  SHELL_CSP_SHA,
  fakeFeed,
  makeKey,
  makeRelease,
  releaseRoutes,
  sha,
  tempDir,
  writeEmbedded,
} from "./testing";
import { createWebLayerUpdater } from "./updater";
import { createWatchdog, type Timers } from "./watchdog";

const key = makeKey("active");
let dir: { path: string; cleanup: () => Promise<void> };
beforeEach(async () => {
  dir = await tempDir();
});
afterEach(async () => {
  await dir.cleanup();
});

const release = makeRelease(key, {
  version: "1.1.0",
  files: {
    "index.html": "<!doctype html><p>app 1.1.0",
    "assets/app-new.js": "new app",
    "rust-licenses.txt": "layer licences (never served)",
  },
});

async function setup() {
  const root = join(dir.path, "embedded");
  await writeEmbedded(root, "1.0.0", {
    "index.html": "<!doctype html><p>embedded",
    "assets/app-old.js": "old app",
    "rust-licenses.txt": "shell licences",
  });
  const embedded = await embeddedSource(root);
  const prepares: { id: number; token: string }[] = [];
  const reloads: number[] = [];
  const open = [1, 2];
  const coordinator = createReloadCoordinator({
    appWindows: () => open.map((id) => ({ id, prepare: (token) => prepares.push({ id, token }) })),
  });
  const updater = createWebLayerUpdater({
    store: createWebStore(join(dir.path, "store")),
    embedded,
    shell: { shellApi: 4, cspSha256: SHELL_CSP_SHA, keys: [key.web] },
    feed: FEED,
    allowLocalFeed: false,
    fetch: fakeFeed(releaseRoutes(release)).fetch,
    log: { info: () => undefined, error: () => undefined },
    emit: () => undefined,
    flushWindows: (onWaiting) => coordinator.flush(onWaiting),
    reloadWindows: () => {
      reloads.push(...open);
      for (const id of open) coordinator.gone(id);
    },
    sleep: () => Promise.resolve(),
  });
  await updater.init();
  const corrupt: (string | null)[] = [];
  const get = (path: string, dest = ""): Promise<ServedResponse> =>
    serveLayered("GET", `app://postapad/${path}`, dest, {
      current: () => updater.current(),
      fallbacks: () => updater.fallbacks(),
      readShell: (p) => embedded.read(p),
      isCorrupt: (e) => e instanceof CorruptBlobError,
      onCorrupt: (layer: LayerSource) => {
        corrupt.push(layer.id);
        if (layer.id !== null) void updater.corrupt(layer.id);
      },
      onUnreadable: () => undefined,
    });
  const text = (r: ServedResponse) => Buffer.from(r.body as Uint8Array).toString("utf8");
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));
  /** Lets the updater queue run until `cond` holds (file I/O takes several turns). */
  const until = async (cond: () => boolean): Promise<void> => {
    for (let i = 0; i < 500 && !cond(); i++) await tick();
    expect(cond()).toBe(true);
  };

  /** Check, download and apply, answering the flush handshake from both windows. */
  async function install(): Promise<void> {
    expect((await updater.check()).state).toBe("available");
    await updater.download();
    for (const id of open) coordinator.booted(id);
    const applying = updater.apply();
    await until(() => coordinator.waiting() === 2);
    expect(updater.state()).toMatchObject({ state: "applying", waiting: 2 });
    expect(reloads).toEqual([]);
    const token = prepares.at(-1)?.token ?? "";
    coordinator.prepared(1, token);
    coordinator.prepared(2, token);
    await applying;
    expect(reloads).toEqual([1, 2]);
    reloads.length = 0;
  }
  return {
    updater,
    coordinator,
    embedded,
    prepares,
    reloads,
    corrupt,
    get,
    text,
    tick,
    until,
    install,
  };
}

describe("serving the chosen web layer", () => {
  it("serves the applied layer after every window flushed, with shell-owned files from the shell", async () => {
    const s = await setup();
    expect(s.text(await s.get("", "document"))).toContain("embedded");
    await s.install();
    expect(s.updater.current().id).toBe(release.id);
    const page = await s.get("", "document");
    expect(s.text(page)).toContain("app 1.1.0");
    expect(page.headers["Content-Security-Policy"]).toBeTruthy();
    expect(page.headers["Content-Type"]).toBe("text/html; charset=utf-8");
    expect(s.text(await s.get("assets/app-new.js"))).toBe("new app");
    // A lazy chunk of a window still on the old layer comes from the previous (here embedded) layer.
    expect(s.text(await s.get("assets/app-old.js"))).toBe("old app");
    // The shell's own file wins over a file of the same name in the layer.
    expect(s.text(await s.get("rust-licenses.txt"))).toBe("shell licences");
    // release.json is the exact signed bytes.
    expect(Buffer.from((await s.get("release.json")).body as Uint8Array)).toEqual(
      release.manifestBytes,
    );
  });

  it("rolls back when a stored file fails its hash on read", async () => {
    const s = await setup();
    await s.install();
    await s.updater.booted(release.id);
    s.coordinator.booted(1); // the reloaded pages rendered their shell
    s.coordinator.booted(2);
    await writeFile(
      join(dir.path, "store", "blobs", sha(release.files["assets/app-new.js"]!)),
      "new apX",
    );
    const r = await s.get("assets/app-new.js");
    expect(r.status).toBe(404);
    expect(s.corrupt).toEqual([release.id]);
    // The rollback waits for the flush of the booted windows, then reloads them.
    await s.until(() => s.coordinator.waiting() === 2);
    expect(s.reloads).toEqual([]);
    const token = s.prepares.at(-1)?.token ?? "";
    s.coordinator.prepared(1, token);
    s.coordinator.prepared(2, token);
    await s.updater.idle();
    expect(s.reloads).toEqual([1, 2]);
    expect(s.updater.current().id).toBeNull();
    expect(s.updater.state().rolledBack).toEqual({ from: "1.1.0", to: "1.0.0" });
    expect(s.text(await s.get("", "document"))).toContain("embedded");
  });

  it("rolls back a layer that never reports booted, through the backstop timer", async () => {
    const s = await setup();
    const pending: (() => void)[] = [];
    const timers: Timers = { set: (fn) => pending.push(fn), clear: () => undefined };
    const dog = createWatchdog({
      timeoutMs: 30_000,
      probation: () => {
        const id = s.updater.probation();
        return id !== null && s.updater.current().id === id ? id : null;
      },
      served: () => s.updater.current().id,
      onFail: (id) => void s.updater.bootFailed(id),
      timers,
    });
    await s.install();
    // The reload navigated both windows: armed on probation, neither page has booted yet.
    dog.arm(1);
    dog.arm(2);
    expect(dog.armed()).toBe(2);
    pending[0]?.();
    await s.updater.idle();
    // No booted page: the rollback does not wait for a flush that no page would answer.
    expect(s.updater.current().id).toBeNull();
    expect(s.updater.probation()).toBeNull();
    expect(s.reloads).toEqual([1, 2]);
    // A late report changes nothing, and the failed layer is not offered again.
    expect(dog.booted(1)).toMatchObject({ layer: release.id, confirm: false, late: true });
    expect((await s.updater.check()).state).toBe("none");
  });
});
