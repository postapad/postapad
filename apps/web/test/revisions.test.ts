import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemoryBackend,
  StorageError,
  type StorageEvent,
  type StorageListener,
} from "@postapad/core";
import { AutoSnapshots, type AutoSnapshotDeps } from "../src/revisions/auto";
import {
  getRevisionNotices,
  isTracked,
  restoreRevision,
  setNoteTracked,
  snapshotNow,
} from "../src/revisions/state";
import { createNote, getText, resetNotesForTests, saveText, startNotes } from "../src/notes/store";
import { resetSettingsStoreForTests } from "../src/settings/store";

const A = "01HZY3J5Q4X7M9N2P8R6S0T1V2";

function harness(over: Partial<AutoSnapshotDeps> = {}) {
  let listener: StorageListener = () => undefined;
  const taken: string[] = [];
  const state = { composing: false, enabled: true, tracked: true };
  const auto = new AutoSnapshots({
    watch: (fn) => {
      listener = fn;
      return () => undefined;
    },
    tracked: () => state.tracked,
    enabled: () => state.enabled,
    composing: () => state.composing,
    snapshot: async (id) => void taken.push(id),
    idleMs: () => 1000,
    retryMs: 100,
    ...over,
  });
  const send = (e: Partial<StorageEvent> & { kind: "note" }) =>
    listener({
      change: "updated",
      id: A as never,
      rev: "1",
      origin: "local",
      ...e,
    } as StorageEvent);
  return { auto, taken, state, send };
}

describe("automatic snapshots", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("snapshots a note once it was idle for the idle time; each edit restarts the wait", async () => {
    const h = harness();
    h.send({ kind: "note" });
    await vi.advanceTimersByTimeAsync(900);
    h.send({ kind: "note" });
    await vi.advanceTimersByTimeAsync(900);
    expect(h.taken).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(h.taken).toEqual([A]);
    expect(h.auto.pending()).toEqual([]);
  });

  it("never fires during an IME composition: it retries until the composition ends", async () => {
    const h = harness();
    h.send({ kind: "note" });
    h.state.composing = true;
    await vi.advanceTimersByTimeAsync(1000 + 100 * 5);
    expect(h.taken).toEqual([]);
    expect(h.auto.pending()).toEqual([A]);
    h.state.composing = false;
    await vi.advanceTimersByTimeAsync(100);
    expect(h.taken).toEqual([A]);
  });

  it("ignores other tabs' changes, untracked notes and read-only tabs", async () => {
    const h = harness();
    h.send({ kind: "note", origin: "external" });
    h.send({ kind: "note", change: "moved" });
    expect(h.auto.pending()).toEqual([]);
    h.state.tracked = false;
    h.send({ kind: "note" });
    expect(h.auto.pending()).toEqual([]);
    h.state.tracked = true;
    h.state.enabled = false;
    h.send({ kind: "note" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.taken).toEqual([]);
  });

  it("drops the wait when the note is trashed or no longer tracked", async () => {
    const h = harness();
    h.send({ kind: "note" });
    h.send({ kind: "note", change: "trashed" });
    expect(h.auto.pending()).toEqual([]);
    h.send({ kind: "note" });
    h.state.tracked = false;
    h.auto.retrack();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.taken).toEqual([]);
  });

  it("takes due snapshots when the page is hidden, but not mid-composition", async () => {
    const h = harness();
    h.send({ kind: "note" });
    h.state.composing = true;
    await h.auto.flushDue();
    expect(h.taken).toEqual([]);
    h.state.composing = false;
    await h.auto.flushDue();
    expect(h.taken).toEqual([A]);
  });
});

describe("history actions", () => {
  beforeEach(async () => {
    resetSettingsStoreForTests();
  });
  afterEach(() => resetNotesForTests());

  it("snapshots, restores as new revisions, and reports a full storage without removing anything", async () => {
    const backend = new MemoryBackend();
    await startNotes(backend);
    const id = await createNote();
    const first = await snapshotNow(id);
    expect(first).toMatchObject({ ok: true, created: true });
    const v1 = (await getText(id)).text;
    const { rev } = await getText(id);
    await saveText(id, v1 + "more\n", rev);
    const r = await restoreRevision(id, first.ok ? first.revision.id : "");
    expect(r).toEqual({ ok: true, changed: true });
    expect((await getText(id)).text).toBe(v1);
    const h = await backend.listRevisions(id);
    expect(h.revisions.map((x) => x.reason)).toEqual(["restore", "before-restore", "manual"]);

    vi.spyOn(backend, "saveRevision").mockRejectedValueOnce(
      new StorageError("quota-exceeded", "full"),
    );
    await saveText(id, v1 + "again\n", (await getText(id)).rev);
    expect(await snapshotNow(id)).toEqual({ ok: false, reason: "full" });
    expect(getRevisionNotices().map((n) => n.kind)).toContain("full");
    expect((await backend.listRevisions(id)).revisions).toHaveLength(3);
    expect(await snapshotNow(id)).toMatchObject({ ok: true, created: true });
    expect(getRevisionNotices().map((n) => n.kind)).not.toContain("full");
  });

  it("per-note tracking is stored in the settings", () => {
    expect(isTracked(A)).toBe(false);
    setNoteTracked(A.toLowerCase(), true);
    expect(isTracked(A)).toBe(true);
    setNoteTracked(A, false);
    expect(isTracked(A)).toBe(false);
  });
});
