// Explicit link rewrites: updating the text of links to a renamed note, converting title links to id links, the
// chip drawn for a link with no text, and deletions that never take the hidden part of a drawn link.
import { describe, expect, it } from "vitest";
import { clipLinkDeletions } from "../src/editor/links/link-atomic";
import { pushNoteLinks } from "../src/editor/links/link-chips";
import { convertEdit, rewriteLinkTexts, titleLinksIn } from "../src/editor/links/link-texts";
import type { InlineSpec } from "../src/editor/live-preview";

const A = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
const B = "01JFD3Q8ZK7W2N5V9XGMRT4B6D";
const apply = (text: string, edit: { from: number; to: number; insert: string }) =>
  text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
const BS = "\\"; // one backslash

describe("rewriteLinkTexts", () => {
  const olds = new Set(["Old plan"]);
  it("changes only the text of id links to the note whose text is an old title", () => {
    const text = `# x\n[[${A}|Old plan]] and [[${A}|my words]] and [[${B}|Old plan]] and [[${A}]]\n`;
    const r = rewriteLinkTexts(text, A, olds, "New plan");
    expect(r.count).toBe(1);
    expect(r.text).toBe(
      `# x\n[[${A}|New plan]] and [[${A}|my words]] and [[${B}|Old plan]] and [[${A}]]\n`,
    );
  });
  it("keeps anchors, other links and line endings byte for byte", () => {
    const text = `a\r\n[[${A}#Week|Old plan]] [[x]] [[${A.toLowerCase()}|Old plan]]\r\n`;
    const r = rewriteLinkTexts(text, A, olds, "New plan");
    expect(r.text).toBe(`a\r\n[[${A}#Week|New plan]] [[x]] [[${A.toLowerCase()}|New plan]]\r\n`);
    expect(r.count).toBe(2);
  });
  it("escapes the new title and writes a table row's pipe as a backslash and a pipe", () => {
    const r = rewriteLinkTexts(`| a |\n|---|\n| [[${A}${BS}|Old plan]] |\n`, A, olds, "A|B [c]");
    expect(r.text).toBe(`| a |\n|---|\n| [[${A}${BS}|A${BS}|B ${BS}[c${BS}]]] |\n`);
  });
  it("leaves links in code", () => {
    const text = "`[[" + A + "|Old plan]]`\n\n```\n[[" + A + "|Old plan]]\n```\n";
    expect(rewriteLinkTexts(text, A, olds, "New").count).toBe(0);
  });
  it("matches after NFC and changes nothing for an untitled note", () => {
    const decomposed = "한글".normalize("NFD");
    const r = rewriteLinkTexts(`[[${A}|${decomposed}]]`, A, new Set(["한글"]), "새 제목");
    expect(r.text).toBe(`[[${A}|새 제목]]`);
    expect(rewriteLinkTexts(`[[${A}|Old plan]]`, A, olds, "").count).toBe(0);
  });
});

describe("title links to id links", () => {
  it("finds title links only", () => {
    const text = `see [[Plan]] and [[Plan#Week|the week]] and [[${A}|x]]`;
    const found = titleLinksIn(text);
    expect(found.map((l) => [l.title, l.anchor, l.text])).toEqual([
      ["Plan", null, null],
      ["Plan", "Week", "the week"],
    ]);
  });
  it("writes [[ID|title]], keeping the text and the anchor", () => {
    const text = `see [[Plan]] and [[Plan#Week|the week]]!`;
    const [one, two] = titleLinksIn(text);
    const e1 = convertEdit(text, [{ link: one!, id: A }], 0)!;
    expect(apply(text, e1)).toBe(`see [[${A}|Plan]] and [[Plan#Week|the week]]!`);
    const e2 = convertEdit(text, [{ link: two!, id: A }], 0)!;
    expect(apply(text, e2)).toBe(`see [[Plan]] and [[${A}#Week|the week]]!`);
  });
  it("converts several links in one edit and keeps the caret in place", () => {
    const text = `a [[One]] b [[Two]] c`;
    const links = titleLinksIn(text);
    const e = convertEdit(
      text,
      [
        { link: links[0]!, id: A },
        { link: links[1]!, id: B },
      ],
      text.length,
    )!;
    const next = apply(text, e);
    expect(next).toBe(`a [[${A}|One]] b [[${B}|Two]] c`);
    expect(e.selFrom).toBe(next.length);
    const inside = convertEdit(text, [{ link: links[0]!, id: A }], 4)!;
    expect(inside.selFrom).toBe(`a [[${A}|One]]`.length);
    const before = convertEdit(text, [{ link: links[1]!, id: B }], 3)!;
    expect(before.selFrom).toBe(3);
  });
  it("writes a pipe in a table row as a backslash and a pipe", () => {
    const text = `| a |\n| [[Plan]] |\n`;
    const [l] = titleLinksIn(text);
    expect(apply(text, convertEdit(text, [{ link: l!, id: A }], 0)!)).toBe(
      `| a |\n| [[${A}${BS}|Plan]] |\n`,
    );
  });
});

describe("a link with no text", () => {
  const resolve = Object.assign(() => "ok" as const, { title: () => "Plan B" });
  const specs = (text: string, sel: { from: number; to: number }[] = []) => {
    const out: InlineSpec[] = [];
    pushNoteLinks(out, text, sel, resolve);
    return out;
  };
  it("is drawn as the target's current title; the text is unchanged", () => {
    const text = `x [[${A}]] y`;
    expect(specs(text)).toEqual([
      {
        type: "chiptext",
        from: 2,
        to: 2 + `[[${A}]]`.length,
        text: "Plan B",
        cls: expect.any(String) as string,
      },
    ]);
  });
  it("shows the raw link while a selection touches it, for a title link, and when no title is known", () => {
    expect(specs(`x [[${A}]]`, [{ from: 4, to: 4 }])[0]?.type).toBe("mark");
    expect(specs("x [[Plan]]")[0]?.type).toBe("mark");
    const none: InlineSpec[] = [];
    pushNoteLinks(none, `x [[${A}]]`, [], () => "ok");
    expect(none[0]?.type).toBe("mark");
  });
});

describe("clipLinkDeletions", () => {
  const link = `[[${A}|text]]`;
  const text = `ab ${link} cd`;
  const open = { from: 3, to: 3 + `[[${A}|`.length };
  const close = { from: 3 + link.length - 2, to: 3 + link.length };
  const hidden = (r: { from: number; to: number }) =>
    (r.from >= open.from && r.to <= open.to) || (r.from >= close.from && r.to <= close.to);
  const run = (from: number, to: number, insert = "") =>
    clipLinkDeletions(text, [{ from, to, insert }], hidden);
  const result = (from: number, to: number, insert = "") => {
    const c = run(from, to, insert) ?? [{ from, to, insert }];
    let out = text;
    for (const x of [...c].reverse()) out = out.slice(0, x.from) + x.insert + out.slice(x.to);
    return out;
  };

  it("leaves a deletion that does not touch a hidden part", () => {
    expect(run(0, 2)).toBeNull();
    expect(run(open.to, open.to + 2)).toBeNull(); // two characters of the text
  });
  it("stops at the boundary: a deletion of only a hidden part deletes nothing", () => {
    expect(run(open.from, open.to)).toEqual([]);
    expect(run(close.from, close.to)).toEqual([]);
  });
  it("keeps the hidden parts when a selection ends inside the link", () => {
    expect(result(1, open.to + 2)).toBe(`a[[${A}|xt]] cd`);
    expect(result(close.from - 2, close.to + 2)).toBe(`ab [[${A}|te]]d`);
  });
  it("removes the whole link when the selection covers it, or all of its text", () => {
    expect(result(3, 3 + link.length)).toBe("ab  cd");
    expect(result(open.to, close.from)).toBe("ab  cd");
    expect(result(2, 3 + link.length + 1)).toBe("abcd");
  });
  it("types over a selection that starts inside the hidden part after the kept part", () => {
    expect(result(open.from + 1, open.to + 2, "Z")).toBe(`ab [[${A}|Zxt]] cd`);
  });
});
