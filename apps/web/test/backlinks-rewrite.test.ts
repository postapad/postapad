import { describe, expect, it } from "vitest";
import { findLinks } from "@postapad/core";
import { planIdRewrite } from "../src/panels/backlinks/rewrite";

const ID = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
const FM = "---\nid: 01JFD3Q8ZK7W2N5V9XGMRT4B70\n---\n";
const first = (body: string) => findLinks(body).notes[0]!;
const apply = (text: string, e: { from: number; to: number; insert: string }) =>
  text.slice(0, e.from) + e.insert + text.slice(e.to);

describe("planIdRewrite", () => {
  it("keeps the shown text of a link without display text", () => {
    const body = "# Me\nsee [[Alpha]] now\n";
    const doc = FM + body;
    const e = planIdRewrite(doc, first(body), ID)!;
    expect(apply(doc, e)).toBe(`${FM}# Me\nsee [[${ID}|Alpha]] now\n`);
    expect(e.selFrom).toBe(e.from + e.insert.length);
  });

  it("keeps anchor and text, and escapes the bar in a table row", () => {
    const body = "| a |\n| - |\n| [[Alpha#Part\\|the alpha]] |\n";
    const doc = FM + body;
    const e = planIdRewrite(doc, first(body), ID)!;
    expect(e.insert).toBe(`[[${ID}#Part\\|the alpha]]`);
  });

  it("uses line-view offsets for CRLF text", () => {
    const body = "a\r\nb [[Alpha]]\r\n";
    const doc = FM + body;
    const e = planIdRewrite(doc, first(body), ID)!;
    const view = doc.replace(/\r\n?/g, "\n");
    expect(view.slice(e.from, e.to)).toBe("[[Alpha]]");
  });

  it("finds the link again after the text moved, and refuses when it is gone or not unique", () => {
    const body = "x [[Alpha]]\n";
    const shown = first(body);
    const moved = FM + "new line\n" + body;
    const e = planIdRewrite(moved, shown, ID)!;
    expect(apply(moved, e)).toContain(`[[${ID}|Alpha]]`);
    expect(planIdRewrite(FM + "nothing\n", shown, ID)).toBeNull();
    expect(planIdRewrite(FM + "x [[Alpha]] and [[Alpha]]\n", shown, ID)).not.toBeNull(); // same place
    expect(planIdRewrite(FM + "pp [[Alpha]] and [[Alpha]]\n", shown, ID)).toBeNull();
  });

  it("does not rewrite an id link", () => {
    const body = `[[${ID}]]`;
    expect(planIdRewrite(FM + body, first(body), ID)).toBeNull();
  });
});
