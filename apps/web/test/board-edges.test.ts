import { describe, expect, it } from "vitest";
import { findNoteLinks } from "@postapad/core";
import {
  appendNoteLink,
  deriveEdges,
  edgeSegment,
  linksTo,
  removeNoteLinks,
  type LinkedNote,
} from "../src/board/edges";
import { inlineRuns, previewBlocks } from "../src/board/excerpt";

const A = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
const B = "01JFD3Q8ZK7W2N5V9XGMRT4B6D";
const resolve = (t: { kind: string; id?: string; title?: string }) =>
  t.kind === "id" ? t.id! : t.title === "Beta" ? B : null;
const note = (body: string): LinkedNote => ({ body, links: findNoteLinks(body) });

describe("board edges", () => {
  it("derives edges from links between stickers only", () => {
    const edges = deriveEdges(
      new Map([
        [
          A,
          note(
            `see [[${B}|Beta]] and [[Beta]] and [[ZZZZZZZZZZZZZZZZZZZZZZZZZZ|x]] and [[${A}|me]]`,
          ),
        ],
        [B, note("nothing")],
      ]),
      new Set([A, B]),
      resolve,
    );
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({ source: A, target: B });
    expect(edges[0]!.links.map((l) => l.raw)).toEqual([`[[${B}|Beta]]`, "[[Beta]]"]);
  });
  it("ignores quotes of a note", () => {
    const body = `> [[${B}|Beta]]\n> copied\n`;
    expect(linksTo(body, findNoteLinks(body), B, resolve as never)).toEqual([]);
  });
  it("draws the line between the borders", () => {
    const s = edgeSegment({ x: 0, y: 0, w: 100, h: 100 }, { x: 300, y: 0, w: 100, h: 100 });
    expect(s).toEqual({ x1: 100, y1: 50, x2: 300, y2: 50 });
  });
});

describe("connecting notes in text", () => {
  const link = `[[${B}|Beta]]`;
  it("appends on a new last line, keeping the line ending", () => {
    expect(appendNoteLink("---\nid: x\n---\nhello\n", link)).toBe(
      `---\nid: x\n---\nhello\n${link}\n`,
    );
    expect(appendNoteLink("hello", link)).toBe(`hello\n${link}`);
    expect(appendNoteLink("a\r\nb\r\n", link)).toBe(`a\r\nb\r\n${link}\r\n`);
    expect(appendNoteLink("| a | b |\n", link)).toBe(`| a | b |\n\n${link}\n`);
  });
  it("refuses to write a link that would be code", () => {
    expect(appendNoteLink("```\ncode\n", link)).toBeNull();
  });
  it("removes a link, and its line when it is alone", () => {
    const text = `a\n${link}\nsee ${link} now\n`;
    const body = text;
    const found = findNoteLinks(body).map((l) => ({ from: l.from, to: l.to }));
    expect(removeNoteLinks(text, found)).toBe("a\nsee now\n");
  });
});

describe("sticker previews", () => {
  it("draws quotes, nested emphasis, links and note links", () => {
    const b = previewBlocks("> - quoted *item*\n> > deeper\n## T ##\n", "x");
    expect(b[0]).toMatchObject({ kind: "item", quote: 1 });
    expect(b[1]).toMatchObject({ kind: "quote", quote: 2 });
    expect(b[2]).toMatchObject({ kind: "heading", level: 2 });
    expect(b[2]!.runs).toEqual([{ text: "T" }]);
    expect(inlineRuns("***x***")).toEqual([{ text: "x", bold: true, italic: true }]);
    expect(inlineRuns("`a` \\*b\\*")).toEqual([{ text: "a", code: true }, { text: " *b*" }]);
    expect(inlineRuns(`[[${B}|Beta]] https://x.io/a.`)).toEqual([
      { text: "Beta", link: "note", href: B },
      { text: " " },
      { text: "https://x.io/a", link: "url", href: "https://x.io/a" },
      { text: "." },
    ]);
    expect(inlineRuns(`[[${B}]]`, () => "Title")).toEqual([
      { text: "Title", link: "note", href: B },
    ]);
  });
});
