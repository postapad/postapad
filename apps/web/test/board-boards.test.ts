import { describe, expect, it } from "vitest";
import {
  createBoard,
  initialState,
  parseBoards,
  renameBoard,
  restoreBoard,
  serializeBoards,
  trashBoard,
} from "../src/board/boards";
import { previewBlocks } from "../src/board/excerpt";
import { createPositionStore } from "../src/board/store";

describe("boards", () => {
  it("creates, renames, trashes and restores without losing stickers", () => {
    let s = initialState();
    s = { ...s, boards: [{ ...s.boards[0]!, items: { n1: { x: 1, y: 2, z: 1 } } }] };
    s = createBoard(s, "  Plans  ");
    expect(s.boards.map((b) => b.name)).toEqual(["", "Plans"]);
    expect(s.active).toBe(s.boards[1]!.id);
    s = renameBoard(s, s.active, "Roadmap");
    expect(s.boards[1]!.name).toBe("Roadmap");
    const trashed = trashBoard(s, "b1");
    expect(trashed.boards).toHaveLength(1);
    expect(trashed.trash[0]!.items.n1).toBeDefined();
    expect(trashBoard(trashed, trashed.boards[0]!.id)).toBe(trashed); // the last board stays
    const back = restoreBoard(trashed, "b1");
    expect(back.boards).toHaveLength(2);
    expect(back.active).toBe("b1");
  });

  it("round-trips and reads the older single-board form", () => {
    const s = createBoard(initialState(), "A");
    expect(parseBoards(serializeBoards(s))).toEqual(s);
    const old = parseBoards(
      JSON.stringify({ v: 2, items: { n1: { x: 3, y: 4, z: 1 } }, groups: {} }),
    );
    expect(old.boards).toHaveLength(1);
    expect(old.boards[0]!.items.n1).toMatchObject({ x: 3, y: 4 });
    expect(parseBoards("not json").boards).toHaveLength(1);
  });

  it("keeps each board's stickers apart in the store", () => {
    const data = new Map<string, string>();
    const ls = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
    } as unknown as Storage;
    const st = createPositionStore(ls);
    st.add("n1", null);
    const first = st.activeId();
    st.createBoard("Two");
    expect(st.has("n1")).toBe(false);
    st.add("n1", null);
    st.switchBoard(first);
    expect(st.has("n1")).toBe(true);
    expect(st.deleteBoard(st.activeId())).toBe(true);
    expect(st.deletedBoards()).toHaveLength(1);
    expect(createPositionStore(ls).boards()).toHaveLength(1);
  });
});

describe("sticker markdown", () => {
  it("makes a table block with alignment and keeps link targets", () => {
    const b = previewBlocks("| A | B |\n| :-: | --: |\n| x | [s](https://e.com) |\n\nafter", "T");
    expect(b[0]!.kind).toBe("table");
    expect(b[0]!.align).toEqual(["center", "right"]);
    expect(b[0]!.rows).toHaveLength(2);
    expect(b[0]!.rows![1]![1]![0]).toMatchObject({ text: "s", link: "url", href: "https://e.com" });
    expect(b[1]!.kind).toBe("text");
  });
});
