import { describe, expect, it } from "vitest";
import { createNoteText } from "../format/edit";
import { noteSection, noteSectionRange } from "./flatten";
import { noteOutline } from "./outline";

const fm = createNoteText({
  id: "01HZZZZZZZZZZZZZZZZZZZZZZZ" as never,
  created: "2026-01-01T00:00:00Z",
  updated: "2026-01-01T00:00:00Z",
});

describe("noteOutline", () => {
  it("lists ATX and setext headings with level, text, anchor and offsets", () => {
    const text = "# One\n\nbody\n\nTwo\n===\n\n### **Three** and `code`\n\nFour\n----\n";
    const items = noteOutline(text);
    expect(items.map((i) => [i.level, i.text])).toEqual([
      [1, "One"],
      [1, "Two"],
      [3, "Three and code"],
      [2, "Four"],
    ]);
    expect(items.map((i) => i.anchor)).toEqual(items.map((i) => i.text));
    expect(items.map((i) => i.line)).toEqual([0, 4, 7, 9]);
    const two = items[1]!;
    expect(text.slice(two.from, two.to)).toBe("Two\n===");
    expect(text.slice(items[0]!.from, items[0]!.to)).toBe("# One");
  });

  it("ignores frontmatter, code fences (also unclosed), quotes, lists and empty headings", () => {
    const body =
      "# Real\n\n```\n# not a heading\n```\n\n> # quoted\n\n- # in a list\n\n#\n\n## Last\n\n~~~\n# open fence\n";
    const text = fm + body;
    const items = noteOutline(text);
    expect(items.map((i) => i.text)).toEqual(["Real", "Last"]);
    expect(text.slice(items[0]!.from, items[0]!.to)).toBe("# Real");
    // line counts the frontmatter lines
    expect(text.split("\n")[items[1]!.line]).toBe("## Last");
  });

  it("handles Korean text and CRLF text", () => {
    const text = "# 회의록\r\n\r\n## 안건 ##\r\n\r\n본문\r\n";
    const items = noteOutline(text);
    expect(items.map((i) => i.text)).toEqual(["회의록", "안건"]);
    expect(text.slice(items[1]!.from, items[1]!.to)).toBe("## 안건 ##");
    expect(items.map((i) => i.line)).toEqual([0, 2]);
  });

  it("uses the same heading rule as note sections: every anchor finds its section", () => {
    const body = "# A *b* [c](d)\ntext\n\nTitle\nline two\n---\nx\n## Z\ny\n";
    for (const item of noteOutline(body)) expect(noteSection(body, item.anchor)).not.toBeNull();
    expect(noteOutline(body).map((i) => i.text)).toEqual(["A b c", "Title line two", "Z"]);
  });

  it("returns nothing for a note without headings", () => {
    expect(noteOutline("")).toEqual([]);
    expect(noteOutline("just text\n")).toEqual([]);
  });
});

describe("noteSectionRange", () => {
  const body = "intro\n\n## One\nfirst\n\n### Sub\nx\n\n## Two\nsecond\n";
  it("runs from the heading line to the next heading of the same or a higher level", () => {
    const r = noteSectionRange(body, "One")!;
    expect(body.slice(r.from, r.to)).toBe("## One\nfirst\n\n### Sub\nx\n\n");
    expect(body.slice(r.from, r.to)).toBe(noteSection(body, "One"));
  });
  it("reaches the end for the last section and is null for an unknown heading", () => {
    const r = noteSectionRange(body, "two")!;
    expect(r.to).toBe(body.length);
    expect(noteSectionRange(body, "Three")).toBeNull();
  });
  it("ignores headings inside fenced code", () => {
    const b = "## A\n```\n## B\n```\n## C\n";
    expect(noteSectionRange(b, "B")).toBeNull();
    const a = noteSectionRange(b, "A")!;
    expect(b.slice(a.from, a.to)).toBe("## A\n```\n## B\n```\n");
  });
});
