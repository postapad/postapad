import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BlobWriteError,
  CorruptBlobError,
  EMPTY_STATE,
  addFailed,
  createWebStore,
  parseStateFile,
} from "./store";
import { sha, tempDir } from "./testing";

let dir: { path: string; cleanup: () => Promise<void> };
beforeEach(async () => {
  dir = await tempDir();
});
afterEach(async () => {
  await dir.cleanup();
});

const ID = "1.1.0+0123456789ab";

describe("state.json", () => {
  it("validates every field and refuses anything else", () => {
    const good = {
      ...EMPTY_STATE,
      active: ID,
      probation: ID,
      complete: [ID],
      floor: { version: "1.1.0" },
    };
    expect(parseStateFile(good)).toEqual(good);
    expect(parseStateFile({ ...good, schema: 2 })).toBeNull();
    expect(parseStateFile({ ...good, active: "../x" })).toBeNull();
    expect(parseStateFile({ ...good, probation: "1.2.0+0123456789ab" })).toBeNull();
    expect(parseStateFile({ ...good, failed: ["x"] })).toBeNull();
    expect(parseStateFile({ ...good, floor: { version: "1.0" } })).toBeNull();
  });

  it("caps failed at 50, dropping the oldest", () => {
    let failed: string[] = [];
    for (let i = 0; i < 55; i++) failed = addFailed(failed, `1.0.${i}+0123456789ab`);
    expect(failed).toHaveLength(50);
    expect(failed[0]).toBe("1.0.5+0123456789ab");
  });

  it("writes atomically and reads back; a corrupt file resets to embedded", async () => {
    const store = createWebStore(dir.path);
    expect(await store.open()).toEqual({ stateRule: null });
    await store.writeState({ ...EMPTY_STATE, active: ID, floor: { version: "1.1.0" } });
    const again = createWebStore(dir.path);
    await again.open();
    expect(again.state().active).toBe(ID);
    expect((await readdir(dir.path)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    await writeFile(join(dir.path, "state.json"), "{broken");
    const third = createWebStore(dir.path);
    expect(await third.open()).toEqual({ stateRule: "state-unreadable" });
    expect(third.state()).toEqual(EMPTY_STATE);
    await expect(third.writeState({ ...EMPTY_STATE, active: "evil" })).rejects.toThrow();
  });

  it("empties tmp/ at open", async () => {
    await mkdir(join(dir.path, "tmp"), { recursive: true });
    await writeFile(join(dir.path, "tmp", "x.part"), "half");
    await createWebStore(dir.path).open();
    expect(await readdir(join(dir.path, "tmp"))).toEqual([]);
  });
});

describe("blobs", () => {
  it("stores a matching blob and reads it verified", async () => {
    const store = createWebStore(dir.path);
    await store.open();
    const body = Buffer.from("hello world");
    await store.putBlob(sha(body), body.byteLength, [body.subarray(0, 5), body.subarray(5)]);
    expect(await store.hasBlob(sha(body), body.byteLength)).toBe(true);
    expect(await store.hasBlob(sha(body), 3)).toBe(false);
    expect((await store.readVerified(sha(body))).toString()).toBe("hello world");
  });

  it("refuses a wrong hash, a short body and an overflow, leaving no part file", async () => {
    const store = createWebStore(dir.path);
    await store.open();
    const body = Buffer.from("abc");
    const bad = (p: Promise<void>) => expect(p).rejects.toEqual(new BlobWriteError("mismatch"));
    await bad(store.putBlob(sha("xyz"), 3, [body]));
    await bad(store.putBlob(sha(body), 4, [body]));
    let pulled = 0;
    function* endless() {
      for (;;) {
        pulled++;
        yield body;
      }
    }
    await bad(store.putBlob(sha(body), 3, endless()));
    expect(pulled).toBe(2);
    expect(await readdir(join(dir.path, "tmp"))).toEqual([]);
    expect(await readdir(join(dir.path, "blobs"))).toEqual([]);
  });

  it("throws CorruptBlobError when bytes on disk changed or are missing", async () => {
    const store = createWebStore(dir.path);
    await store.open();
    const body = Buffer.from("abc");
    await store.putBlob(sha(body), 3, [body]);
    await writeFile(join(dir.path, "blobs", sha(body)), "abd");
    await expect(store.readVerified(sha(body))).rejects.toBeInstanceOf(CorruptBlobError);
    await expect(store.readVerified(sha("none"))).rejects.toBeInstanceOf(CorruptBlobError);
  });

  it("reports a disk error on write", async () => {
    const store = createWebStore(dir.path, {
      ...(await import("node:fs/promises")),
      open: () => Promise.reject(Object.assign(new Error("full"), { code: "ENOSPC" })),
    });
    await store.open();
    await expect(store.putBlob(sha("a"), 1, [Buffer.from("a")])).rejects.toEqual(
      new BlobWriteError("disk"),
    );
  });
});

describe("layers and gc", () => {
  it("keeps the given layers and the blobs they reference", async () => {
    const { makeKey, makeRelease } = await import("./testing");
    const key = makeKey();
    const store = createWebStore(dir.path);
    await store.open();
    const r1 = makeRelease(key, {
      version: "1.1.0",
      files: { "index.html": "one", "a.js": "shared" },
    });
    const r2 = makeRelease(key, {
      version: "1.2.0",
      files: { "index.html": "two", "a.js": "shared" },
    });
    for (const r of [r1, r2]) {
      await store.putLayer(r.id, { manifest: r.manifestBytes, sig: r.sigBytes });
      for (const b of Object.values(r.files)) await store.putBlob(sha(b), b.byteLength, [b]);
    }
    expect(await store.layerIds()).toEqual([r1.id, r2.id].sort());
    expect((await store.layer(r1.id))?.manifest.equals(r1.manifestBytes)).toBe(true);
    const removed = await store.gc([r2.id]);
    expect(removed).toEqual({ layers: 1, blobs: 1 });
    expect(await store.layerIds()).toEqual([r2.id]);
    expect((await readdir(join(dir.path, "blobs"))).sort()).toEqual(
      [sha("shared"), sha("two")].sort(),
    );
    expect(await readFile(join(dir.path, "blobs", sha("shared")), "utf8")).toBe("shared");
  });
});
