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
  UNMERGED_LABELS_KEY,
  flushLabels,
  labelsFileForExport,
  resetLabelsForTests,
  setLabelDefs,
  startLabelsWith,
} from "../src/labels/store";
import { SETTINGS_KEY } from "../src/settings/schema";
import { resetSettingsStoreForTests } from "../src/settings/store";

const LABELS = "labels.json" as const;

class FakeStorage {
  private map = new Map<string, string>();
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, String(v));
  }
  removeItem(k: string) {
    this.map.delete(k);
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
    expect(JSON.parse(ls.getItem(SETTINGS_KEY)!).labels).toHaveLength(4);
    expect(await fileText()).toBeNull();
    expect(
      JSON.parse(await labelsFileForExport()).labels.map((l: { name: string }) => l.name),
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
    const m = JSON.parse(ls.getItem(PENDING_LABELS_KEY)!) as { text: string; base: string | null };
    expect(m.text).toContain("핵심"); // before anything was awaited
    expect(m.base).toBeNull(); // no file existed yet
    await done;
    expect(ls.getItem(PENDING_LABELS_KEY)).toBeNull();
    expect(await fileText()).toBe(m.text);
  });

  it("keeps the copy when the write fails; a flush writes it", async () => {
    await start();
    const real = backend.writeVaultFile.bind(backend);
    let fail = true;
    vi.spyOn(backend, "writeVaultFile").mockImplementation((...a) =>
      fail ? Promise.reject(new StorageError("io-error", "disk")) : real(...a),
    );
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await setLabelDefs(renameLabel(getLabelDefs(), 0, "핵심"))).toBe(false);
    expect(ls.getItem(PENDING_LABELS_KEY)).not.toBeNull();
    fail = false;
    await flushLabels();
    expect(await fileText()).toContain("핵심");
    expect(ls.getItem(PENDING_LABELS_KEY)).toBeNull();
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

  it("keeps a copy whose base is gone (the file changed since) instead of overwriting", async () => {
    await put(createLabelsFile([{ name: "a", color: "red", slot: null }]));
    const stored = await fileText();
    const text = createLabelsFile([{ name: "b", color: "blue", slot: null }]);
    ls.setItem(PENDING_LABELS_KEY, JSON.stringify({ text, base: "old-rev", at: 1 }));
    await start();
    expect(await fileText()).toBe(stored);
    expect(ls.getItem(PENDING_LABELS_KEY)).toBeNull();
    expect(JSON.parse(ls.getItem(UNMERGED_LABELS_KEY)!)).toMatchObject({ text });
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
