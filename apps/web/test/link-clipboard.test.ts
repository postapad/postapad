import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { selectedLinkChip } from "../src/editor/links/link-open-button";

const ID = "01JABCDEFGHJKMNPQRSTVWXYZ0";
const doc = `before\n[[${ID}|see this]] after\nnext line`;

describe("note-link chip selected as a whole", () => {
  const chipFrom = doc.indexOf("[[");
  const chipTo = doc.indexOf("]]") + 2;
  const at = (from: number, to: number) =>
    selectedLinkChip(EditorState.create({ doc, selection: { anchor: from, head: to } }));
  it("is found when the selection is exactly the link text", () => {
    const chip = at(chipFrom, chipTo);
    expect(chip && doc.slice(chip.from, chip.to)).toBe(`[[${ID}|see this]]`);
  });
  it("is not found for a partial or wider selection", () => {
    expect(at(chipFrom, chipTo - 1)).toBeUndefined();
    expect(at(chipFrom - 1, chipTo)).toBeUndefined();
    expect(at(chipFrom, chipFrom)).toBeUndefined();
  });
});
