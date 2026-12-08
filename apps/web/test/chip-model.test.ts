import { describe, expect, it } from "vitest";
import { chipExtents, chipAt, inChipText, moveChip, snapDrop } from "../src/editor/chip-model";

const names = ["중요", "idea"];
const ID = "01JABCDEFGHJKMNPQRSTVWXYZ0";
const slice = (t: string, c: { from: number; to: number }) => t.slice(c.from, c.to);

describe("chipExtents", () => {
  it("finds open labels, resolved labels with their stamp, and links", () => {
    const text = `a [중요] b ~~[idea]~~ ✅ 2026-12-05T14:02:11+09:00 c [[${ID}|see this]] d`;
    const chips = chipExtents(text, names);
    expect(chips.map((c) => slice(text, c))).toEqual([
      "[중요]",
      "~~[idea]~~ ✅ 2026-12-05T14:02:11+09:00",
      `[[${ID}|see this]]`,
    ]);
    expect(slice(text, { from: chips[0]!.innerFrom, to: chips[0]!.innerTo })).toBe("중요");
    const link = chips[2]!;
    expect(slice(text, { from: link.innerFrom, to: link.innerTo })).toBe("see this");
  });

  it("leaves a stamp that does not follow the closing tildes outside the chip", () => {
    const text = "[idea] ✅ 2026-12-05 x";
    expect(chipExtents(text, names).map((c) => slice(text, c))).toEqual(["[idea]"]);
  });

  it("has no inner text for a link without text", () => {
    const text = `x [[${ID}]]`;
    const [c] = chipExtents(text, names);
    expect(c?.innerFrom).toBe(-1);
    expect(inChipText(c!, 5, 5)).toBe(false);
  });

  it("ignores the frontmatter and code", () => {
    const text = "---\ntitle: [idea]\n---\n`[idea]`\n[idea]";
    expect(chipExtents(text, names)).toHaveLength(1);
  });

  it("finds a chip by position", () => {
    const text = "[idea][중요]";
    const chips = chipExtents(text, names);
    expect(chipAt(chips, 0)?.from).toBe(0);
    expect(chipAt(chips, 6)?.from).toBe(6);
    expect(chipAt(chips, 12)).toBeNull();
  });
});

describe("moveChip", () => {
  const apply = (text: string, m: NonNullable<ReturnType<typeof moveChip>>) => {
    const ch = [...m.changes].sort((a, b) => b.from - a.from);
    let out = text;
    for (const c of ch) out = out.slice(0, c.from) + (c.insert ?? "") + out.slice(c.to);
    return out;
  };

  it("moves a label forward and back, byte-exact except the span", () => {
    const text = "one [idea] two three";
    const chip = chipExtents(text, names)[0]!;
    const fwd = moveChip(text, names, chip, text.indexOf(" three"))!;
    const out = apply(text, fwd);
    expect(out).toBe("one  two[idea] three");
    expect(out.slice(fwd.selFrom, fwd.selTo)).toBe("[idea]");
    const back = moveChip(out, names, chipExtents(out, names)[0]!, 0)!;
    expect(apply(out, back)).toBe("[idea]one  two three");
  });

  it("moves a resolved label with its stamp", () => {
    const stamp = "✅ 2026-12-05T14:02:11+09:00";
    const text = `~~[idea]~~ ${stamp} tail\nnext `;
    const chip = chipExtents(text, names)[0]!;
    const m = moveChip(text, names, chip, text.length)!;
    expect(apply(text, m)).toBe(` tail\nnext ~~[idea]~~ ${stamp}`);
    // Right after a letter `~~` does not open strikethrough (GFM flanking): the label would read as open.
    expect(moveChip(text, names, chip, text.length - 1)).toBeNull();
  });

  it("moves a link with Korean text across lines", () => {
    const text = `가 [[${ID}|링크 글]] 나\n다`;
    const chip = chipExtents(text, names)[0]!;
    const m = moveChip(text, names, chip, text.length)!;
    expect(apply(text, m)).toBe(`가  나\n다[[${ID}|링크 글]]`);
  });

  it("does nothing for a drop on or inside itself, and never into the frontmatter", () => {
    const text = "---\ntitle: x\n---\na [idea] b";
    const chip = chipExtents(text, names)[0]!;
    expect(moveChip(text, names, chip, chip.from)).toBeNull();
    expect(moveChip(text, names, chip, chip.to)).toBeNull();
    expect(moveChip(text, names, chip, 5)).toBeNull();
  });

  it("refuses a drop that would change what the note reads as", () => {
    const text = "[idea] x\n```\ncode\n```";
    const chip = chipExtents(text, names)[0]!;
    expect(moveChip(text, names, chip, text.indexOf("code"))).toBeNull(); // into a code block
    const split = `~~[중요]~~ ✅ 2026-12-05 t [idea]`;
    const c2 = chipExtents(split, names).find((c) => slice(split, c) === "[idea]")!;
    expect(moveChip(split, names, c2, split.indexOf(" ✅"))).toBeNull(); // between `~~` and its stamp
  });

  it("keeps a link inside or outside a table row", () => {
    const text = `| a |\n| - |\n| [[${ID}|x]] |\nplain`;
    const chip = chipExtents(text, names)[0]!;
    expect(moveChip(text, names, chip, text.length)).toBeNull();
  });
});

describe("snapDrop", () => {
  it("moves a position inside another chip to its nearer edge", () => {
    const text = "a [idea] b";
    const chips = chipExtents(text, names);
    expect(snapDrop(chips, 4)).toBe(2);
    expect(snapDrop(chips, 7)).toBe(8);
    expect(snapDrop(chips, 4, "right")).toBe(8);
    expect(snapDrop(chips, 4, "left")).toBe(2);
    expect(snapDrop(chips, 9)).toBe(9);
  });
});
