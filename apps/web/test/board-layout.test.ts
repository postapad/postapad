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
  serializePositions,
  topZ,
} from "../src/board/layout";
import { excerptLines } from "../src/board/excerpt";
import { boardEntries } from "../src/board/entries";
import { createPositionStore, POSITIONS_KEY } from "../src/board/store";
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
    const p = { a: { x: 1, y: 2, z: 3 } };
    expect(parsePositions(serializePositions(p))).toEqual(p);
  });
});

describe("excerpt", () => {
  it("takes the first non-empty lines as plain text and skips a heading that repeats the title", () => {
    const body = "# Title\n\nline one\r\n\n  two   words \n<b>x</b>\nfour\nfive\nsix\n";
    expect(excerptLines(body, "Title")).toEqual([
      "line one",
      "two words",
      "<b>x</b>",
      "four",
      "five",
    ]);
    expect(excerptLines("# Other\nbody", "Title")).toEqual(["# Other", "body"]);
    expect(excerptLines("", "x")).toEqual([]);
  });
  it("cuts long lines without splitting a surrogate pair", () => {
    const line = "a".repeat(79) + "😀" + "tail";
    const [out] = excerptLines(line, "x");
    expect(out).toBe("a".repeat(79) + "…");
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
    } as Storage;
  };

  it("keeps places under a postapad: key and reloads them", () => {
    const ls = fake();
    const a = createPositionStore(ls);
    a.move("n1", { x: 40, y: 50 }, null);
    expect(POSITIONS_KEY.startsWith("postapad:")).toBe(true);
    expect(ls.getItem(POSITIONS_KEY)).toContain("n1");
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
  it("lists pinned notes of the notes list only", () => {
    const out = boardEntries([
      e("a", {}),
      e("b", { pinned: false }),
      e("c", { trashedAt: 5 }),
      e("d", { archived: true }),
    ]);
    expect(out.map((x) => x.id)).toEqual(["a"]);
  });
});
