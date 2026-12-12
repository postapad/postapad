import { describe, expect, it } from "vitest";
import { snapLinkSelection } from "../src/editor/links/link-select";

const ID = "01JABCDEFGHJKMNPQRSTVWXYZ0";
const LINK = `[[${ID}|see this]]`;
const text = `alpha ${LINK} omega\nnext line`;
const from = text.indexOf("[[");
const to = from + LINK.length;
const textFrom = text.indexOf("see");
const textTo = to - 2;
const drawn = () => true;
const raw = () => false;
const snap = (a: number, b: number, hidden: () => boolean = drawn) =>
  snapLinkSelection(text, a, b, hidden);

describe("pointer selection across a drawn note-link chip", () => {
  it("takes the whole link when it ends just inside the hidden closing part", () => {
    expect(snap(2, textTo)).toEqual({ from: 2, to });
    expect(snap(2, to)).toEqual({ from: 2, to });
  });
  it("takes the whole link when it starts just inside the hidden opening part", () => {
    expect(snap(textFrom, to + 3)).toEqual({ from, to: to + 3 });
  });
  it("selects the link as an object when exactly its text is selected", () => {
    expect(snap(textFrom, textTo)).toEqual({ from, to });
    expect(text.slice(from, to)).toBe(LINK);
  });
  it("leaves a hidden part out when none of the chip's text is covered", () => {
    expect(snap(2, textFrom)).toEqual({ from: 2, to: from });
    expect(snap(textTo, to + 3)).toEqual({ from: to, to: to + 3 });
  });
  it("keeps a selection of part of the chip's text", () => {
    expect(snap(2, textFrom + 3)).toEqual({ from: 2, to: textFrom + 3 });
    expect(snap(textFrom + 1, textTo - 1)).toEqual({ from: textFrom + 1, to: textTo - 1 });
  });
  it("keeps selections that do not reach the link, and empty ones", () => {
    expect(snap(0, from)).toEqual({ from: 0, to: from });
    expect(snap(to, text.length)).toEqual({ from: to, to: text.length });
    expect(snap(textTo, textTo)).toEqual({ from: textTo, to: textTo });
  });
  it("does nothing to a link shown as its source", () => {
    expect(snap(2, textTo, raw)).toEqual({ from: 2, to: textTo });
    expect(snap(textFrom, textTo, raw)).toEqual({ from: textFrom, to: textTo });
  });
  it("spans several lines and links", () => {
    const two = `${LINK}\n${LINK}`;
    const second = LINK.length + 1;
    expect(snapLinkSelection(two, LINK.length - 2, second + LINK.length - 2, drawn)).toEqual({
      from: LINK.length,
      to: second + LINK.length,
    });
  });
});
