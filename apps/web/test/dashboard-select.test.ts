// Selection store and bulk actions of the dashboard, with a fake notes store.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NoteEntry } from "../src/notes/model";
import {
  applyBulk,
  archiveKind,
  bulkMessage,
  pinKind,
  undoBulk,
  type BulkOps,
} from "../src/views/dashboard/bulk";
import {
  clearSelection,
  getSelectedIds,
  headerState,
  pruneSelection,
  rangeBetween,
  replaceWithRange,
  resetSelectionForTests,
  selectAllShown,
  selectRangeTo,
  syncShown,
  toggleAllShown,
  toggleSelected,
} from "../src/views/dashboard/selection";

afterEach(() => resetSelectionForTests());

describe("selection", () => {
  const ids = ["a", "b", "c", "d", "e"];
  it("toggles, selects all, clears", () => {
    syncShown(ids);
    toggleSelected("b");
    toggleSelected("d");
    expect(getSelectedIds()).toEqual(["b", "d"]);
    expect(headerState(ids, getSelectedIds())).toBe("some");
    toggleAllShown();
    expect(getSelectedIds()).toEqual(ids);
    expect(headerState(ids, getSelectedIds())).toBe("all");
    toggleAllShown();
    expect(getSelectedIds()).toEqual([]);
    expect(headerState(ids, [])).toBe("none");
    expect(headerState([], [])).toBe("none");
  });
  it("shift range from the anchor, either direction", () => {
    syncShown(ids);
    toggleSelected("b");
    selectRangeTo(3);
    expect(getSelectedIds()).toEqual(["b", "c", "d"]);
    clearSelection();
    toggleSelected("d");
    selectRangeTo(1);
    expect(getSelectedIds()).toEqual(["d", "b", "c"]);
    expect(rangeBetween(ids, null, 2)).toEqual(["c"]);
    expect(rangeBetween(ids, "zz", 2)).toEqual(["c"]);
    expect(rangeBetween(ids, "a", 9)).toEqual([]);
  });
  it("shift+arrow range grows and shrinks around the anchor", () => {
    syncShown(ids);
    replaceWithRange(1, 2);
    expect(getSelectedIds()).toEqual(["b", "c"]);
    replaceWithRange(2, 3);
    expect(getSelectedIds()).toEqual(["b", "c", "d"]);
    replaceWithRange(3, 2);
    expect(getSelectedIds()).toEqual(["b", "c"]);
  });
  it("drops ids that are no longer shown and keeps the rest", () => {
    syncShown(ids);
    selectAllShown();
    syncShown(["b", "x", "e"]);
    pruneSelection();
    expect(getSelectedIds()).toEqual(["b", "e"]);
  });
});

function entry(id: string, p: Partial<NoteEntry> = {}): NoteEntry {
  return {
    id,
    title: id,
    pinned: false,
    archived: false,
    readOnly: false,
    trashedAt: null,
    group: "",
    ...p,
  } as unknown as NoteEntry;
}

function fakeOps(entries: NoteEntry[], over: Partial<BulkOps> = {}) {
  const log: string[] = [];
  const map = new Map(entries.map((e) => [e.id, e]));
  const texts = new Map(entries.map((e) => [e.id, { text: `T-${e.id}\n`, rev: "r1" }]));
  const ops: BulkOps = {
    canWrite: () => true,
    entry: (id) => map.get(id),
    run: async (fn) => {
      log.push("run:start");
      try {
        return await fn();
      } finally {
        log.push("run:end");
      }
    },
    setPinned: async (id, v) => void log.push(`pin:${id}:${v}`),
    archive: async (id) => void log.push(`archive:${id}`),
    unarchive: async (id) => void log.push(`unarchive:${id}`),
    move: async (id, g) => void log.push(`move:${id}:${g}`),
    trash: async (id) => {
      log.push(`trash:${id}`);
      return id !== "held";
    },
    restore: async (id) => void log.push(`restore:${id}`),
    read: async (id) => texts.get(id)!,
    write: async (id, text, rev) => {
      const cur = texts.get(id)!;
      if (cur.rev !== rev) throw new Error("conflict");
      log.push(`write:${id}`);
      texts.set(id, { text, rev: "r2" });
      return "r2";
    },
    labelNames: () => ["x"],
    ...over,
  };
  return { ops, log, texts };
}

describe("bulk actions", () => {
  it("pins in selection order, skips read-only, ignores notes already pinned", async () => {
    const { ops, log } = fakeOps([
      entry("a"),
      entry("b", { readOnly: true }),
      entry("c", { pinned: true }),
      entry("d"),
    ]);
    const r = await applyBulk("pin", ["d", "a", "b", "c"], "", ops);
    expect(log).toEqual(["run:start", "pin:d:true", "pin:a:true", "run:end"]);
    expect(r.changed.map((c) => c.id)).toEqual(["d", "a"]);
    expect(r.skipped).toBe(1);
  });
  it("undo reverts exactly the changed notes, newest first, in one run", async () => {
    const { ops, log } = fakeOps([entry("a"), entry("b", { pinned: true }), entry("c")]);
    const r = await applyBulk("pin", ["a", "b", "c"], "", ops);
    log.length = 0;
    expect(await undoBulk(r.changed, ops)).toBe(0);
    expect(log).toEqual(["run:start", "pin:c:false", "pin:a:false", "run:end"]);
  });
  it("kinds flip when every selected note already is", () => {
    expect(pinKind([entry("a", { pinned: true }), entry("b", { pinned: true })])).toBe("unpin");
    expect(pinKind([entry("a", { pinned: true }), entry("b")])).toBe("pin");
    expect(archiveKind([entry("a", { archived: true })])).toBe("unarchive");
    expect(archiveKind([])).toBe("archive");
  });
  it("moves to a group and back; skips notes already there", async () => {
    const { ops, log } = fakeOps([entry("a", { group: "x" }), entry("b", { group: "y" })]);
    const r = await applyBulk("move", ["a", "b"], "x", ops);
    expect(r.changed.map((c) => c.id)).toEqual(["b"]);
    log.length = 0;
    await undoBulk(r.changed, ops);
    expect(log).toContain("move:b:y");
  });
  it("trash counts a note held by another window as skipped and Undo restores the others", async () => {
    const { ops, log } = fakeOps([entry("a"), entry("held"), entry("c")]);
    const r = await applyBulk("trash", ["a", "held", "c"], "", ops);
    expect(r.changed.map((c) => c.id)).toEqual(["a", "c"]);
    expect(r.skipped).toBe(1);
    log.length = 0;
    await undoBulk(r.changed, ops);
    expect(log).toEqual(["run:start", "restore:c", "restore:a", "run:end"]);
  });
  it("a failing write skips that note and the rest still run", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { ops } = fakeOps([entry("a"), entry("b")], {
      archive: async (id) => {
        if (id === "a") throw new Error("disk");
      },
    });
    const r = await applyBulk("archive", ["a", "b"], "", ops);
    expect(r.changed.map((c) => c.id)).toEqual(["b"]);
    expect(r.skipped).toBe(1);
  });
  it("read-only vault skips everything", async () => {
    const { ops } = fakeOps([entry("a")], { canWrite: () => false });
    const r = await applyBulk("pin", ["a"], "", ops);
    expect(r).toEqual({ changed: [], skipped: 1 });
  });
  it("add label appends the label line; Undo restores the text only while the rev is the one written", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { ops, texts } = fakeOps([entry("a"), entry("b")]);
    const r = await applyBulk("label", ["a", "b"], "x", ops);
    expect(r.changed).toHaveLength(2);
    expect(texts.get("a")!.text).toBe("T-a\n[x]");
    texts.set("b", { text: "edited\n[x]", rev: "r9" }); // b changed after the bulk write
    expect(await undoBulk(r.changed, ops)).toBe(1);
    expect(texts.get("a")!.text).toBe("T-a\n");
    expect(texts.get("b")!.text).toBe("edited\n[x]");
  });
  it("a note that already has the label is skipped", async () => {
    const { ops } = fakeOps([entry("a")]);
    ops.read = async () => ({ text: "T\n[x]\n", rev: "r1" });
    const r = await applyBulk("label", ["a"], "x", ops);
    expect(r).toEqual({ changed: [], skipped: 1 });
  });
  it("message names the count and the skipped notes", async () => {
    const { ops } = fakeOps([entry("a"), entry("b", { readOnly: true })]);
    const r = await applyBulk("pin", ["a", "b"], "", ops);
    expect(bulkMessage("pin", r)).toBe("Pinned 1 notes, 1 skipped");
    expect(bulkMessage("pin", { changed: [], skipped: 2 })).toBe("2 skipped");
  });
});
