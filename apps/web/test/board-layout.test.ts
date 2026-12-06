import { describe, expect, it } from "vitest";
import {
  BIG_STEP,
  CARD_H,
  CARD_W,
  GAP,
  STEP,
  bringToFront,
  clampPos,
  defaultPos,
  keyMove,
  parsePositions,
  placeCard,
  placeOf,
  pruneMissing,
  serializeLayout,
  parseLayout,
  addCard,
  removeCard,
  resizeCard,
  keyResize,
  moveSet,
  clampDelta,
  freeSlot,
  sizeOf,
  MIN_W,
  MAX_W,
  topZ,
} from "../src/board/layout";
import { inline, previewBlocks } from "../src/board/excerpt";
import {
  expandSelection,
  groupCards,
  groupOf,
  nextGroupId,
  parseGroups,
  pruneGroups,
  ungroupCards,
} from "../src/board/groups";
import { boardEntries } from "../src/board/entries";
import { createPositionStore, LAYOUT_KEY } from "../src/board/store";
import type { NoteEntry } from "../src/notes/model";

const area = { width: 1000, height: 600 };

describe("layout", () => {
  it("clamps a card inside the area and never below zero", () => {
    expect(clampPos({ x: -50, y: -1 }, area)).toEqual({ x: 0, y: 0 });
    expect(clampPos({ x: 5000, y: 5000 }, area)).toEqual({
      x: area.width - CARD_W,
      y: area.height - CARD_H,
    });
    expect(clampPos({ x: 10.6, y: 3.2 }, null)).toEqual({ x: 11, y: 3 });
    expect(clampPos({ x: 50, y: 50 }, { width: 10, height: 10 })).toEqual({ x: 0, y: 0 });
  });

  it("puts unplaced cards in rows from the top left", () => {
    const slot = CARD_W + GAP;
    const cols = Math.floor((area.width - GAP) / slot);
    expect(defaultPos(0, area)).toEqual({ x: GAP, y: GAP });
    expect(defaultPos(1, area)).toEqual({ x: GAP + slot, y: GAP });
    expect(defaultPos(cols, area)).toEqual({ x: GAP, y: GAP + CARD_H + GAP });
  });

  it("draws a stored place (kept inside the area) or the default one", () => {
    const stored = { a: { x: 9999, y: 40, z: 3 } };
    expect(placeOf("a", 0, stored, area)).toEqual({ x: area.width - CARD_W, y: 40, z: 3 });
    expect(placeOf("b", 0, stored, area)).toEqual({ x: GAP, y: GAP, z: 0 });
  });

  it("raises a card above the others and moves it", () => {
    let s = placeCard({}, "a", { x: 10, y: 10 }, area);
    s = placeCard(s, "b", { x: 30, y: 30 }, area);
    expect(topZ(s)).toBe(2);
    s = bringToFront(s, "a", { x: 0, y: 0 });
    expect(s.a).toEqual({ x: 10, y: 10, z: 3 });
    expect(bringToFront(s, "a", { x: 0, y: 0 })).toBe(s);
    // A card with no stored place keeps where it was drawn.
    expect(bringToFront(s, "c", { x: 7, y: 8 }).c).toEqual({ x: 7, y: 8, z: 4 });
    // Moving the card that is already on top does not raise it again.
    expect(placeCard(s, "a", { x: 20, y: 20 }, area).a!.z).toBe(3);
  });

  it("moves by arrow keys, with larger steps for shift", () => {
    expect(keyMove("ArrowRight", false, { x: 0, y: 0 })).toEqual({ x: STEP, y: 0 });
    expect(keyMove("ArrowUp", true, { x: 100, y: 100 })).toEqual({ x: 100, y: 100 - BIG_STEP });
    expect(keyMove("a", false, { x: 0, y: 0 })).toBeNull();
  });

  it("prunes only places of notes that no longer exist", () => {
    const s = { a: { x: 1, y: 1, z: 1 }, b: { x: 2, y: 2, z: 2 } };
    expect(pruneMissing(s, new Set(["a", "b", "c"]))).toBe(s);
    expect(pruneMissing(s, new Set(["a"]))).toEqual({ a: s.a });
    expect(s.b).toBeDefined();
  });

  it("reads stored places field by field and drops what is unusable", () => {
    expect(parsePositions(null)).toEqual({});
    expect(parsePositions("{not json")).toEqual({});
    expect(parsePositions('{"items":[1]}')).toEqual({});
    const raw = JSON.stringify({
      v: 1,
      items: { ok: { x: 5, y: 6, z: 2 }, bad: { x: "1", y: 2 }, nan: null, big: { x: 1e9, y: -4 } },
    });
    expect(parsePositions(raw)).toEqual({
      ok: { x: 5, y: 6, z: 2 },
      big: { x: 20000, y: 0, z: 0 },
    });
    const p = { a: { x: 1, y: 2, z: 3 }, b: { x: 4, y: 5, z: 6, w: 300, h: 200 } };
    const l = { items: p, groups: { g1: ["a", "b"] } };
    expect(parseLayout(serializeLayout(l))).toEqual(l);
    expect(parseLayout("{bad")).toEqual({ items: {}, groups: {} });
  });

  it("adds a card at a free place and removes it again", () => {
    let s = addCard({}, "a", 1000);
    expect(s.a).toMatchObject({ x: GAP, y: GAP, z: 1 });
    s = addCard(s, "b", 1000);
    expect(s.b!.x).toBe(GAP + CARD_W + GAP);
    expect(addCard(s, "a", 1000)).toBe(s);
    s = removeCard(s, "a");
    expect(freeSlot(s, 1000)).toEqual({ x: GAP, y: GAP });
    expect(removeCard(s, "zzz")).toBe(s);
  });

  it("resizes inside the limits and keeps the place", () => {
    const s = placeCard({}, "a", { x: 10, y: 20 }, null);
    const r = resizeCard(s, "a", { w: 5000, h: 1 }, { x: 0, y: 0 });
    expect(r.a).toMatchObject({ x: 10, y: 20, w: MAX_W, h: 96 });
    expect(resizeCard(r, "a", { w: 5000, h: 1 }, { x: 0, y: 0 })).toBe(r);
    expect(sizeOf(r.a)).toEqual({ w: MAX_W, h: 96 });
    expect(sizeOf(undefined, "circle")).toEqual({ w: 176, h: 176 });
    expect(keyResize("ArrowLeft", true, { w: 150, h: 150 })).toEqual({ w: MIN_W, h: 150 });
    expect(keyResize("ArrowDown", false, { w: 200, h: 150 })).toEqual({ w: 200, h: 150 + STEP });
    expect(keyResize("x", false, { w: 1, h: 1 })).toBeNull();
    // Moving or raising a resized card keeps its size.
    expect(placeCard(r, "a", { x: 1, y: 1 }, null).a!.w).toBe(MAX_W);
    expect(bringToFront(placeCard(r, "b", { x: 0, y: 0 }, null), "a", { x: 0, y: 0 }).a!.w).toBe(
      MAX_W,
    );
  });

  it("moves several cards by one delta that never pushes any of them out", () => {
    let s = placeCard({}, "a", { x: 10, y: 50 }, null);
    s = placeCard(s, "b", { x: 100, y: 5 }, null);
    s = placeCard(s, "c", { x: 300, y: 300 }, null);
    expect(clampDelta(s, ["a", "b"], -50, 20)).toEqual({ dx: -10, dy: 20 });
    const m = moveSet(s, ["a", "b"], 30, 40);
    expect(m.a).toMatchObject({ x: 40, y: 90 });
    expect(m.b).toMatchObject({ x: 130, y: 45 });
    expect(m.c).toBe(s.c);
    expect(m.a!.z).toBeGreaterThan(s.c!.z);
    expect(m.b!.z).toBeGreaterThan(m.a!.z);
    expect(moveSet(s, ["zzz"], 1, 1)).toBe(s);
  });
});

describe("groups", () => {
  it("makes one group of the cards and of the groups they touch", () => {
    let g = groupCards({}, ["a", "b"], "g1");
    expect(g).toEqual({ g1: ["a", "b"] });
    expect(groupCards(g, ["c"], "g2")).toBe(g); // one card is no group
    g = groupCards(g, ["b", "c"], "g2");
    expect(g.g2!.slice().sort()).toEqual(["a", "b", "c"]);
    expect(nextGroupId(g)).toBe("g1");
    expect(groupOf(g, "c")).toBe("g2");
    expect([...expandSelection(g, ["c"])].sort()).toEqual(["a", "b", "c"]);
  });
  it("ungroups whole groups and prunes missing members", () => {
    const g = { g1: ["a", "b", "c"], g2: ["d", "e"] };
    expect(ungroupCards(g, ["b"])).toEqual({ g2: ["d", "e"] });
    expect(ungroupCards(g, ["x"])).toBe(g);
    expect(pruneGroups(g, (id) => id !== "a")).toEqual({ g1: ["b", "c"], g2: ["d", "e"] });
    expect(pruneGroups(g, (id) => id !== "d")).toEqual({ g1: ["a", "b", "c"] });
    expect(pruneGroups(g, () => true)).toBe(g);
  });
  it("reads stored groups field by field", () => {
    const items = { a: 1, b: 1, c: 1 };
    expect(
      parseGroups({ g1: ["a", "b"], g2: ["b", "c"], g3: "x", g4: ["zz", "c"] }, items),
    ).toEqual({
      g1: ["a", "b"],
    });
    expect(parseGroups([1], items)).toEqual({});
  });
});

describe("preview", () => {
  it("makes blocks of the body and skips a heading that repeats the title", () => {
    const body =
      "# Title\n\nline one\r\n\n- item **bold** and `code`\n  1. nested\n- [x] done\n> quote\n\n```\n  code line\n```\n---\n<b>x</b>\n";
    const b = previewBlocks(body, "Title");
    expect(b.map((x) => x.kind)).toEqual(["text", "item", "item", "task", "quote", "code", "text"]);
    expect(b[1]!.runs).toEqual([
      { text: "item " },
      { text: "bold", bold: true },
      { text: " and " },
      { text: "code", code: true },
    ]);
    expect(b[2]).toMatchObject({ marker: "1.", level: 1 });
    expect(b[3]).toMatchObject({ checked: true });
    // Markup is only ever text.
    expect(b[6]!.runs).toEqual([{ text: "<b>x</b>" }]);
    expect(previewBlocks("# Other\nbody", "Title").map((x) => x.kind)).toEqual(["heading", "text"]);
    expect(previewBlocks("", "x")).toEqual([]);
  });
  it("reads emphasis, links and snake_case", () => {
    expect(inline("a *b* ~~c~~ [d](http://x) snake_case_name")).toEqual([
      { text: "a " },
      { text: "b", italic: true },
      { text: " " },
      { text: "c", strike: true },
      { text: " " },
      { text: "d", link: "url", href: "http://x" },
      { text: " snake_case_name" },
    ]);
    expect(inline("**a _b_ c**")).toEqual([
      { text: "a ", bold: true },
      { text: "b", bold: true, italic: true },
      { text: " c", bold: true },
    ]);
  });
  it("cuts long lines without splitting a surrogate pair", () => {
    const [out] = previewBlocks("a".repeat(239) + "😀" + "tail", "x");
    expect(out!.runs).toEqual([{ text: "a".repeat(239) + "…" }]);
  });
});

describe("position store", () => {
  const fake = (): Storage => {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
      clear: () => m.clear(),
      key: () => null,
      length: 0,
    };
  };

  it("keeps places under a postapad: key and reloads them", () => {
    const ls = fake();
    const a = createPositionStore(ls);
    a.move("n1", { x: 40, y: 50 }, null);
    expect(LAYOUT_KEY.startsWith("postapad:")).toBe(true);
    expect(ls.getItem(LAYOUT_KEY)).toContain("n1");
    expect(createPositionStore(ls).get().n1).toMatchObject({ x: 40, y: 50 });
  });

  it("prunes missing notes only and notifies subscribers", () => {
    const ls = fake();
    const s = createPositionStore(ls);
    s.move("keep", { x: 1, y: 1 }, null);
    s.move("gone", { x: 2, y: 2 }, null);
    let n = 0;
    s.subscribe(() => n++);
    s.prune(new Set(["keep"]));
    expect(Object.keys(s.get())).toEqual(["keep"]);
    expect(n).toBe(1);
    s.prune(new Set(["keep"]));
    expect(n).toBe(1);
  });

  it("keeps membership, sizes and groups under one key and prunes them together", () => {
    const ls = fake();
    const s = createPositionStore(ls);
    s.add("a", 1000);
    s.add("b", 1000);
    s.add("c", 1000, { x: 400, y: 300 });
    expect(s.has("a") && s.has("b") && s.has("c")).toBe(true);
    expect(s.get().c).toMatchObject({ x: 400, y: 300 });
    s.resize("a", { w: 300, h: 220 }, { x: 0, y: 0 });
    s.group(["a", "b"]);
    s.group(["c"]);
    expect(s.groups()).toEqual({ g1: ["a", "b"] });
    const again = createPositionStore(ls);
    expect(again.get().a).toMatchObject({ w: 300, h: 220 });
    expect(again.groups()).toEqual({ g1: ["a", "b"] });
    s.moveMany(["a", "b"], 5, 5);
    expect(s.get().a!.x).toBe(GAP + 5);
    s.remove("b");
    expect(s.has("b")).toBe(false);
    expect(s.groups()).toEqual({});
    s.group(["a", "c"]);
    s.prune(new Set(["a"]));
    expect(Object.keys(s.get())).toEqual(["a"]);
    expect(s.groups()).toEqual({});
  });

  it("works without storage", () => {
    const s = createPositionStore(undefined);
    s.move("a", { x: 1, y: 1 }, null);
    expect(s.get().a).toBeDefined();
  });
});

describe("board entries", () => {
  const e = (id: string, o: Partial<NoteEntry>) =>
    ({
      id,
      pinned: true,
      trashedAt: null,
      archived: false,
      created: 1,
      modified: 1,
      titleKey: id,
      ...o,
    }) as NoteEntry;
  it("lists the notes on the board that are in the notes list, whether pinned or not", () => {
    const onBoard = { a: 1, b: 1, c: 1, d: 1 } as never;
    const out = boardEntries(
      [
        e("a", { pinned: false }),
        e("b", {}),
        e("c", { trashedAt: 5 }),
        e("d", { archived: true }),
        e("x", {}),
      ],
      onBoard,
    );
    expect(out.map((x) => x.id).sort()).toEqual(["a", "b"]);
  });
});
