import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemoryBackend,
  createLabelsFile,
  MemoryStore,
  StorageError,
  type StorageBackend,
} from "@postapad/core";
import { addLabel, moveLabel, recolorLabel, removeLabel, renameLabel } from "../src/labels/defs";
import {
  getLabelDefs,
  getLabelsState,
  PENDING_LABELS_KEY,
  ownPendingLabelsKey,
  UNMERGED_LABELS_KEY,
  flushLabels,
  labelsFileForExport,
  mergeUnmerged,
  saveUnmergedAsNote,
  resetLabelsForTests,
  setLabelDefs,
  startLabelsWith,
} from "../src/labels/store";
import { SETTINGS_KEY } from "@postapad/core";
import { names as profileNames } from "../src/profiles/active";
import { resetSettingsStoreForTests } from "../src/settings/store";

const LABELS = "labels.json" as const;

class FakeStorage {
  private map = new Map<string, string>();
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, v);
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
  key(i: number) {
    return [...this.map.keys()][i] ?? null;
  }
  get length() {
    return this.map.size;
  }
}

let ls: FakeStorage;
let store: MemoryStore;
let backend: MemoryBackend;

beforeEach(async () => {
  ls = new FakeStorage();
  vi.stubGlobal("localStorage", ls);
  resetSettingsStoreForTests();
  await resetLabelsForTests();
  store = new MemoryStore();
  backend = new MemoryBackend({ store });
});
afterEach(async () => {
  await resetLabelsForTests();
  vi.unstubAllGlobals();
});

const start = (b: StorageBackend = backend) => startLabelsWith(b, { allowVolatile: true });
const fileText = async (): Promise<string | null> => {
  try {
    return (await backend.readVaultFile(LABELS)).text;
  } catch (e) {
    if (e instanceof StorageError && e.code === "not-found") return null;
    throw e;
  }
};
const put = (text: string) => backend.writeVaultFile(LABELS, text, { expectedRev: null });
const names = () => getLabelDefs().map((d) => d.name);

describe("labels store: vault file", () => {
  it("uses the defaults without writing a file when there is nothing to migrate", async () => {
    await start();
    expect(getLabelsState()).toMatchObject({ source: "vault", loaded: true, problem: null });
    expect(names()).toEqual(["중요", "긴급", "확인"]);
    expect(await fileText()).toBeNull();
    // The first edit creates the file.
    expect(await setLabelDefs(addLabel(getLabelDefs(), "보류", "gray"))).toBe(true);
    expect(await fileText()).toBe(
      '{\n  "version": 1,\n  "labels": [\n    { "name": "중요", "color": "red" },\n' +
        '    { "name": "긴급", "color": "orange" },\n    { "name": "확인", "color": "blue" },\n' +
        '    { "name": "보류", "color": "gray" }\n  ]\n}\n',
    );
  });

  it("copies labels saved in the device settings once and keeps the settings value", async () => {
    const settings = JSON.stringify({
      labels: [{ name: "내 라벨", color: "green" }],
      theme: "dark",
    });
    ls.setItem(SETTINGS_KEY, settings);
    await start();
    expect(names()).toEqual(["내 라벨"]);
    expect(await fileText()).toBe(
      '{\n  "version": 1,\n  "labels": [\n    { "name": "내 라벨", "color": "green" }\n  ]\n}\n',
    );
    expect(ls.getItem(SETTINGS_KEY)).toBe(settings);
    // An existing file wins over the settings on the next start.
    await resetLabelsForTests();
    ls.setItem(SETTINGS_KEY, JSON.stringify({ labels: [{ name: "other", color: "red" }] }));
    await start();
    expect(names()).toEqual(["내 라벨"]);
  });

  it("edits rewrite only the changed values and keep unknown members", async () => {
    const text =
      '{\r\n  "x-sync": {"a": 1},\r\n  "version": 1,\r\n  "labels": [\r\n' +
      '    { "name": "중요", "color": "red", "x-note": "keep" },\r\n' +
      '    { "name": "\\u1112\\u116a\\u11a8\\u110b\\u1175\\u11ab", "color": "teal", "slot": 5 }\r\n  ]\r\n}\r\n';
    await put(text);
    await start();
    expect(getLabelDefs()).toEqual([
      expect.objectContaining({ name: "중요", color: "red", slot: 1 }),
      expect.objectContaining({ name: "확인", color: "gray", slot: 5 }), // no teal swatch: shown gray
    ]);
    await setLabelDefs(renameLabel(getLabelDefs(), 0, "핵심"));
    expect(await fileText()).toBe(text.replace('"중요"', '"핵심"'));
    await setLabelDefs(moveLabel(getLabelDefs(), 1, 0));
    const a = '    { "name": "핵심", "color": "red", "x-note": "keep" }';
    const b =
      '    { "name": "\\u1112\\u116a\\u11a8\\u110b\\u1175\\u11ab", "color": "teal", "slot": 5 }';
    expect(await fileText()).toBe(
      '{\r\n  "x-sync": {"a": 1},\r\n  "version": 1,\r\n  "labels": [\r\n' +
        `${b},\r\n${a}\r\n  ]\r\n}\r\n`,
    );
    await setLabelDefs(recolorLabel(getLabelDefs(), 0, "green"));
    expect(await fileText()).toContain('"color": "green", "slot": 5');
    expect(await fileText()).toContain('"x-note": "keep"');
  });

  it("applies quick successive edits in order without losing unknown members", async () => {
    await put('{"version": 1, "labels": [{"name": "a", "color": "red", "x": [1]}]}');
    await start();
    void setLabelDefs(addLabel(getLabelDefs(), "b", "blue"));
    void setLabelDefs(moveLabel(getLabelDefs(), 1, 0));
    const last = setLabelDefs(renameLabel(getLabelDefs(), 1, "a2"));
    expect(names()).toEqual(["b", "a2"]); // shown at once
    expect(await last).toBe(true);
    expect(await fileText()).toBe(
      '{"version": 1, "labels": [{ "name": "b", "color": "blue" }, {"name": "a2", "color": "red", "x": [1]}]}',
    );
  });

  it("keeps entries the app does not show next to their neighbours", async () => {
    await put(
      '{"version":1,"labels":[\n{"name":"a"},\n{"name":"bad]"},\n{"name":"b"},\n{"name":"a"}\n]}',
    );
    await start();
    expect(names()).toEqual(["a", "b"]);
    await setLabelDefs(removeLabel(getLabelDefs(), 1));
    expect(await fileText()).toBe(
      '{"version":1,"labels":[\n{"name":"a"},\n{"name":"bad]"},\n{"name":"a"}\n]}',
    );
  });

  it("an invalid file is read-only: defaults shown, never rewritten", async () => {
    const bad = '{"version": 1, "labels": [}';
    await put(bad);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await start();
    warn.mockRestore();
    expect(getLabelsState().problem).toBe("invalid-file");
    expect(names()).toEqual(["중요", "긴급", "확인"]);
    expect(await setLabelDefs(addLabel(getLabelDefs(), "x", "red"))).toBe(false);
    expect(await fileText()).toBe(bad);
    expect(await labelsFileForExport()).toBe(bad); // exported as stored
  });

  it("a newer file is used read-only", async () => {
    const newer = '{"version": 2, "labels": [{"name": "future", "color": "blue"}], "groups": []}';
    await put(newer);
    await start();
    expect(getLabelsState().problem).toBe("newer-file");
    expect(names()).toEqual(["future"]);
    expect(await setLabelDefs([])).toBe(false);
    expect(await fileText()).toBe(newer);
  });

  it("follows changes made by another instance", async () => {
    await start();
    const peer = new MemoryBackend({ store });
    await peer.writeVaultFile(LABELS, '{"version":1,"labels":[{"name":"from peer"}]}', {
      expectedRev: null,
    });
    await vi.waitFor(() => expect(names()).toEqual(["from peer"]));
  });

  it("exports the stored file byte for byte", async () => {
    const text = '{ "labels": [ { "name": "z" } ], "version": 1 }';
    await put(text);
    await start();
    expect(await labelsFileForExport()).toBe(text);
  });
});

describe("labels store: settings fallback", () => {
  it("uses the settings field when the storage does not keep files across reloads", async () => {
    await startLabelsWith(backend); // memory backend, not persistent
    expect(getLabelsState().source).toBe("settings");
    await setLabelDefs(addLabel(getLabelDefs(), "새", "green"));
    expect(names()).toEqual(["중요", "긴급", "확인", "새"]);
    expect((JSON.parse(ls.getItem(SETTINGS_KEY)!) as { labels: unknown[] }).labels).toHaveLength(4);
    expect(await fileText()).toBeNull();
    expect(
      (JSON.parse(await labelsFileForExport()) as { labels: { name: string }[] }).labels.map(
        (l) => l.name,
      ),
    ).toEqual(["중요", "긴급", "확인", "새"]);
  });

  it("uses the settings field when the backend has no vault files", async () => {
    await start(new MemoryBackend({ vaultFiles: false }));
    expect(getLabelsState().source).toBe("settings");
  });
});

describe("labels store: pending copy", () => {
  it("mirrors an edit synchronously and removes the copy once it is stored", async () => {
    await start();
    const done = setLabelDefs(renameLabel(getLabelDefs(), 0, "핵심"));
    const m = JSON.parse(ls.getItem(ownPendingLabelsKey())!) as {
      text: string;
      base: string | null;
    };
    expect(m.text).toContain("핵심"); // before anything was awaited
    expect(m.base).toBeNull(); // no file existed yet
    await done;
    expect(ls.getItem(ownPendingLabelsKey())).toBeNull();
    expect(await fileText()).toBe(m.text);
  });

  it("keeps the copy when the write fails; a flush writes it", async () => {
    await start();
    const real = backend.writeVaultFile.bind(backend);
    let fail = true;
    vi.spyOn(backend, "writeVaultFile").mockImplementation((...a) =>
      fail ? Promise.reject(new StorageError("unavailable", "disk")) : real(...a),
    );
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await setLabelDefs(renameLabel(getLabelDefs(), 0, "핵심"))).toBe(false);
    expect(ls.getItem(ownPendingLabelsKey())).not.toBeNull();
    fail = false;
    await flushLabels();
    expect(await fileText()).toContain("핵심");
    expect(ls.getItem(ownPendingLabelsKey())).toBeNull();
  });

  it("restores a copy left by a closed page when the stored rev is still its base", async () => {
    await put(createLabelsFile([{ name: "a", color: "red", slot: null }]));
    const rec = await backend.readVaultFile(LABELS);
    const text = createLabelsFile([{ name: "b", color: "blue", slot: null }]);
    ls.setItem(PENDING_LABELS_KEY, JSON.stringify({ text, base: rec.rev, at: 1 }));
    await start();
    expect(await fileText()).toBe(text);
    expect(names()).toEqual(["b"]);
    expect(ls.getItem(PENDING_LABELS_KEY)).toBeNull();
  });

  it("each page has its own copy: a gone page's copy is restored, this page's own is left to it", async () => {
    await put(createLabelsFile([{ name: "a", color: "red", slot: null }]));
    const rec = await backend.readVaultFile(LABELS);
    const theirs = createLabelsFile([{ name: "gone page", color: "blue", slot: null }]);
    const goneKey = `${PENDING_LABELS_KEY}:w-0f8a2c1e-gone-page`;
    ls.setItem(goneKey, JSON.stringify({ text: theirs, base: rec.rev, at: 1 }));
    const mine = JSON.stringify({ text: "own", base: rec.rev, at: 2 });
    ls.setItem(ownPendingLabelsKey(), mine);
    await start();
    expect(await fileText()).toBe(theirs);
    expect(ls.getItem(goneKey)).toBeNull();
    expect(ls.getItem(ownPendingLabelsKey())).toBe(mine);
  });

  it("keeps a copy whose base is gone (the file changed since) instead of overwriting", async () => {
    await put(createLabelsFile([{ name: "a", color: "red", slot: null }]));
    const stored = await fileText();
    const text = createLabelsFile([{ name: "b", color: "blue", slot: null }]);
    ls.setItem(PENDING_LABELS_KEY, JSON.stringify({ text, base: "old-rev", at: 1 }));
    await start();
    expect(await fileText()).toBe(stored);
    expect(ls.getItem(PENDING_LABELS_KEY)).toBeNull();
    expect(JSON.parse(ls.getItem(UNMERGED_LABELS_KEY)!)).toMatchObject([{ text }]);
  });

  it("recovery shows a file whose write landed after this tab loaded (the closing page's late write)", async () => {
    const text = createLabelsFile([{ name: "late", color: "green", slot: null }]);
    await put(text);
    ls.setItem(PENDING_LABELS_KEY, JSON.stringify({ text, base: null, at: 1 }));
    const real = backend.readVaultFile.bind(backend);
    // The first read (the load) happens before the other page's write is visible.
    vi.spyOn(backend, "readVaultFile")
      .mockImplementationOnce(() => Promise.reject(new StorageError("not-found", "not yet")))
      .mockImplementation((...a) => real(...a));
    await start();
    expect(names()).toEqual(["late"]);
    expect(ls.getItem(PENDING_LABELS_KEY)).toBeNull();
  });

  it("an unreadable copy is left as it is (writing tab and read-only tab)", async () => {
    ls.setItem(PENDING_LABELS_KEY, "{not json");
    await startLabelsWith(backend, { allowVolatile: true, canWrite: () => false });
    expect(ls.getItem(PENDING_LABELS_KEY)).toBe("{not json");
    await resetLabelsForTests();
    await start();
    expect(ls.getItem(PENDING_LABELS_KEY)).toBe("{not json");
    expect(await fileText()).toBeNull();
  });

  it("a second unmerged copy is added to the list, never written over the first", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await put(createLabelsFile([{ name: "a", color: "red", slot: null }]));
    const one = createLabelsFile([{ name: "one", color: "blue", slot: null }]);
    const two = createLabelsFile([{ name: "two", color: "blue", slot: null }]);
    ls.setItem(PENDING_LABELS_KEY, JSON.stringify({ text: one, base: "gone-1", at: 1 }));
    await start();
    await resetLabelsForTests();
    ls.setItem(PENDING_LABELS_KEY, JSON.stringify({ text: two, base: "gone-2", at: 2 }));
    await start();
    const list = JSON.parse(ls.getItem(UNMERGED_LABELS_KEY)!) as { text: string }[];
    expect(list.map((x) => x.text)).toEqual([one, two]);
    expect(ls.getItem(PENDING_LABELS_KEY)).toBeNull();
  });

  it("keeps the copy in place when the unmerged list cannot be read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await put(createLabelsFile([{ name: "a", color: "red", slot: null }]));
    const copy = JSON.stringify({
      text: createLabelsFile([{ name: "b", color: "blue", slot: null }]),
      base: "gone",
      at: 1,
    });
    ls.setItem(UNMERGED_LABELS_KEY, "garbage");
    ls.setItem(PENDING_LABELS_KEY, copy);
    await start();
    expect(ls.getItem(UNMERGED_LABELS_KEY)).toBe("garbage");
    expect(ls.getItem(PENDING_LABELS_KEY)).toBe(copy);
  });

  it("an edit replaced by a version from elsewhere (conflict) is kept in the unmerged list", async () => {
    await put(createLabelsFile([{ name: "a", color: "red", slot: null }]));
    await start();
    const real = backend.writeVaultFile.bind(backend);
    // Another writer changes the file just before this tab's write lands.
    vi.spyOn(backend, "writeVaultFile").mockImplementationOnce(async (...a) => {
      const other = new MemoryBackend({ store });
      const cur = await other.readVaultFile(LABELS);
      await other.writeVaultFile(
        LABELS,
        createLabelsFile([{ name: "theirs", color: "green", slot: null }]),
        { expectedRev: cur.rev },
      );
      return real(...a);
    });
    expect(await setLabelDefs(renameLabel(getLabelDefs(), 0, "mine"))).toBe(false);
    expect(names()).toEqual(["theirs"]);
    expect(ls.getItem(PENDING_LABELS_KEY)).toBeNull();
    const list = JSON.parse(ls.getItem(UNMERGED_LABELS_KEY)!) as { text: string }[];
    expect(list).toHaveLength(1);
    expect(list[0]!.text).toContain("mine");
  });

  it("a flush after a failed write never writes over a version stored meanwhile", async () => {
    await put(createLabelsFile([{ name: "a", color: "red", slot: null }]));
    await start();
    const real = backend.writeVaultFile.bind(backend);
    let fail = true;
    vi.spyOn(backend, "writeVaultFile").mockImplementation((...a) =>
      fail ? Promise.reject(new StorageError("unavailable", "disk")) : real(...a),
    );
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await setLabelDefs(renameLabel(getLabelDefs(), 0, "mine"))).toBe(false);
    fail = false;
    // Another writer adds a label; this tab reads it (the external event).
    const other = new MemoryBackend({ store });
    const cur = await other.readVaultFile(LABELS);
    const theirs = createLabelsFile([
      { name: "a", color: "red", slot: null },
      { name: "added", color: "green", slot: null },
    ]);
    await other.writeVaultFile(LABELS, theirs, { expectedRev: cur.rev });
    await vi.waitFor(() => expect(names()).toEqual(["a", "added"]));
    await flushLabels();
    expect(await fileText()).toBe(theirs);
    expect(ls.getItem(PENDING_LABELS_KEY)).toBeNull();
    const list = JSON.parse(ls.getItem(UNMERGED_LABELS_KEY)!) as { text: string }[];
    expect(list[0]!.text).toContain("mine");
  });

  it("an edit made on a list that was read again meanwhile is refused (it would drop labels)", async () => {
    await put(createLabelsFile([{ name: "a", color: "red", slot: null }]));
    await start();
    const stale = getLabelDefs();
    const other = new MemoryBackend({ store });
    const cur = await other.readVaultFile(LABELS);
    const theirs = createLabelsFile([
      { name: "a", color: "red", slot: null },
      { name: "added", color: "green", slot: null },
    ]);
    await other.writeVaultFile(LABELS, theirs, { expectedRev: cur.rev });
    await vi.waitFor(() => expect(names()).toEqual(["a", "added"]));
    expect(await setLabelDefs(addLabel(stale, "new", "blue"))).toBe(false);
    expect(await fileText()).toBe(theirs);
    expect(await setLabelDefs(addLabel(getLabelDefs(), "new", "blue"))).toBe(true);
    expect(names()).toEqual(["a", "added", "new"]);
  });

  it("a tab that may not write never recovers or removes the copy", async () => {
    const text = createLabelsFile([{ name: "b", color: "blue", slot: null }]);
    const copy = JSON.stringify({ text, base: null, at: 1 });
    ls.setItem(PENDING_LABELS_KEY, copy);
    await startLabelsWith(backend, { allowVolatile: true, canWrite: () => false });
    expect(await fileText()).toBeNull();
    expect(ls.getItem(PENDING_LABELS_KEY)).toBe(copy);
  });
});

/** Exclusive Web Locks in a FIFO queue, enough for the writer locks of pages (abortable waits included). */
class PageLocks {
  private held = new Set<string>();
  private queue = new Map<string, (() => void)[]>();
  request(name: string, a: unknown, b?: unknown): Promise<unknown> {
    const opts = (typeof a === "function" ? {} : a) as {
      ifAvailable?: boolean;
      signal?: AbortSignal;
    };
    const cb = (typeof a === "function" ? a : b) as (l: unknown) => unknown;
    return new Promise((resolve, reject) => {
      const run = () => {
        this.held.add(name);
        Promise.resolve(cb({ name }))
          .then(resolve, reject)
          .finally(() => {
            this.held.delete(name);
            this.queue.get(name)?.shift()?.();
          });
      };
      if (!this.held.has(name)) {
        run();
        return;
      }
      if (opts.ifAvailable) {
        Promise.resolve(cb(null)).then(resolve, reject);
        return;
      }
      const q = this.queue.get(name) ?? [];
      this.queue.set(name, q);
      q.push(run);
      opts.signal?.addEventListener("abort", () => {
        const i = q.indexOf(run);
        if (i >= 0) q.splice(i, 1);
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
    });
  }
  /** A page that lives: holds its writer lock until the returned function is called (the page closes). */
  page(writer: string): () => void {
    let end: () => void = () => undefined;
    void this.request(
      profileNames().writerLockPrefix + writer,
      () => new Promise<void>((r) => (end = r)),
    );
    return () => end();
  }
}
const ticks = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

describe("labels store: copy of a page that closes while this tab lives", () => {
  const live = "0f8a2c1e-live-page";
  const liveKey = `${PENDING_LABELS_KEY}:w-${live}`;
  let storage: ((e: { key: string | null; newValue: string | null }) => void)[] = [];
  beforeEach(() => {
    storage = [];
    vi.stubGlobal("navigator", { locks: new PageLocks() });
    vi.stubGlobal("window", {
      addEventListener: (t: string, fn: (e: never) => void) => {
        if (t === "storage") storage.push(fn as never);
      },
      removeEventListener: () => undefined,
    });
  });

  it("is restored when that page's lock is released, not only at the next start", async () => {
    const pages = (globalThis.navigator as unknown as { locks: PageLocks }).locks;
    const close = pages.page(live);
    await put(createLabelsFile([{ name: "a", color: "red", slot: null }]));
    const rec = await backend.readVaultFile(LABELS);
    const text = createLabelsFile([{ name: "typed before closing", color: "blue", slot: null }]);
    ls.setItem(liveKey, JSON.stringify({ text, base: rec.rev, at: 1 }));
    await start();
    await ticks();
    expect(names()).toEqual(["a"]); // the page lives: its copy is left alone
    expect(ls.getItem(liveKey)).not.toBeNull();
    close();
    await ticks();
    expect(await fileText()).toBe(text);
    expect(names()).toEqual(["typed before closing"]);
    expect(ls.getItem(liveKey)).toBeNull();
  });

  it("follows a page that starts keeping a copy after this tab started", async () => {
    const pages = (globalThis.navigator as unknown as { locks: PageLocks }).locks;
    await put(createLabelsFile([{ name: "a", color: "red", slot: null }]));
    const rec = await backend.readVaultFile(LABELS);
    await start();
    const close = pages.page(live);
    const text = createLabelsFile([{ name: "late edit", color: "blue", slot: null }]);
    const value = JSON.stringify({ text, base: rec.rev, at: 1 });
    ls.setItem(liveKey, value);
    storage.forEach((fn) => fn({ key: liveKey, newValue: value }));
    await ticks();
    expect(ls.getItem(liveKey)).not.toBeNull();
    close();
    await ticks();
    expect(names()).toEqual(["late edit"]);
    expect(ls.getItem(liveKey)).toBeNull();
  });

  it("a copy that cannot be written in place (the file changed) moves to the unmerged list when the page is gone", async () => {
    const pages = (globalThis.navigator as unknown as { locks: PageLocks }).locks;
    const close = pages.page(live);
    await put(createLabelsFile([{ name: "a", color: "red", slot: null }]));
    const text = createLabelsFile([{ name: "mine", color: "blue", slot: null }]);
    ls.setItem(liveKey, JSON.stringify({ text, base: "some-older-rev", at: 1 }));
    await start();
    close();
    await ticks();
    expect(ls.getItem(liveKey)).toBeNull();
    expect(JSON.parse(ls.getItem(UNMERGED_LABELS_KEY) ?? "[]") as unknown[]).toHaveLength(1);
    expect(names()).toEqual(["a"]);
  });
});

describe("labels store: unmerged copies", () => {
  const copyText = createLabelsFile([
    { name: "a", color: "green", slot: null },
    { name: "extra", color: "purple", slot: null },
  ]);
  const seed = async (canWrite = () => true) => {
    await put(createLabelsFile([{ name: "a", color: "red", slot: null }]));
    ls.setItem(UNMERGED_LABELS_KEY, JSON.stringify([{ text: copyText, base: "old", at: 5 }]));
    await startLabelsWith(backend, { allowVolatile: true, canWrite });
  };

  it("lists the copies with their labels and whether this tab may act", async () => {
    await seed();
    const s = getLabelsState();
    expect(s.writer).toBe(true);
    expect(s.unmerged.map((c) => c.labels?.map((l) => l.name))).toEqual([["a", "extra"]]);
  });

  it("merging stores the union, then removes the copy", async () => {
    await seed();
    expect(await mergeUnmerged(copyText)).toBe(true);
    expect(names()).toEqual(["a", "extra"]);
    expect(await fileText()).toContain('"extra"');
    expect(ls.getItem(UNMERGED_LABELS_KEY)).toBeNull();
    expect(getLabelsState().unmerged).toEqual([]);
  });

  it("keeps the copy when the merged list is not stored", async () => {
    await seed();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(backend, "writeVaultFile").mockRejectedValue(new StorageError("unavailable", "disk"));
    expect(await mergeUnmerged(copyText)).toBe(false);
    expect(JSON.parse(ls.getItem(UNMERGED_LABELS_KEY)!)).toHaveLength(1);
  });

  it("a tab that may not write only shows the copies", async () => {
    await seed(() => false);
    expect(getLabelsState().writer).toBe(false);
    expect(await mergeUnmerged(copyText)).toBe(false);
    expect(await saveUnmergedAsNote(copyText)).toBe(false);
    expect(JSON.parse(ls.getItem(UNMERGED_LABELS_KEY)!)).toHaveLength(1);
  });

  it("an unreadable list is never rewritten", async () => {
    await put(createLabelsFile([{ name: "a", color: "red", slot: null }]));
    ls.setItem(UNMERGED_LABELS_KEY, "{not json");
    await start();
    expect(getLabelsState().unmerged).toEqual([]);
    expect(await mergeUnmerged(copyText)).toBe(false);
    expect(ls.getItem(UNMERGED_LABELS_KEY)).toBe("{not json");
  });
});
