// The read-only Markdown renderer's tree (render/tree.ts): one case per construct, no DOM needed.
import { describe, expect, it } from "vitest";
import { markdownToTree, treeText, type RenderNode } from "../src/render/tree";

const ID = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
const tags = (nodes: readonly RenderNode[]): string[] =>
  nodes.map((n) => (n.t === "el" ? n.tag : "#text"));
const find = (nodes: readonly RenderNode[], tag: string): RenderNode | undefined => {
  for (const n of nodes) {
    if (n.t !== "el") continue;
    if (n.tag === tag) return n;
    const inner = find(n.kids, tag);
    if (inner) return inner;
  }
  return undefined;
};

describe("markdownToTree", () => {
  it("draws headings, paragraphs and emphasis without markers", () => {
    const t = markdownToTree("# Title\n\nSome *em* and **strong** and ~~gone~~ `code`.\n");
    expect(tags(t)).toEqual(["h1", "p"]);
    expect(treeText(t)).toBe("TitleSome em and strong and gone code.");
    expect(find(t, "del")).toBeDefined();
  });

  it("draws setext headings, rules and block quotes", () => {
    const t = markdownToTree("Head\n====\n\n---\n\n> quoted\n");
    expect(tags(t)).toEqual(["h1", "hr", "blockquote"]);
    expect(treeText(t)).toBe("Headquoted");
  });

  it("draws lists, ordered start numbers and task items as glyphs", () => {
    const t = markdownToTree("- [ ] open\n- [x] done\n\n3. three\n4. four\n");
    expect(tags(t)).toEqual(["ul", "ol"]);
    expect(treeText(t)).toBe("☐ open☑ donethreefour");
    expect((find(t, "ol") as { attrs?: Record<string, string> }).attrs?.start).toBe("3");
  });

  it("makes task boxes clickable only when asked", () => {
    const off = markdownToTree("- [ ] a\n");
    expect(JSON.stringify(off)).not.toContain('"kind":"task"');
    const on = markdownToTree("- [ ] a\n", { tasksClickable: true });
    expect(JSON.stringify(on)).toContain('"kind":"task"');
  });

  it("keeps code text as written and tables as tables", () => {
    const t = markdownToTree("```js\nlet a = 1;\n  b\n```\n\n| a | b |\n|:-|-:|\n| 1 | 2 |\n");
    expect(tags(t)).toEqual(["pre", "table"]);
    expect(treeText(t)).toContain("let a = 1;\n  b");
    expect(treeText([find(t, "table")!])).toBe("ab12");
    expect(JSON.stringify(find(t, "th"))).toContain("left");
  });

  it("offers outside links with their address and never makes an action for an unsafe one", () => {
    const t = markdownToTree("[ok](https://example.com) and [bad](javascript:alert(1))\n");
    const json = JSON.stringify(t);
    expect(json).toContain('"url":"https://example.com"');
    expect(json).not.toContain("javascript");
    expect(treeText(t)).toBe("ok and bad");
  });

  it("draws images as a description chip, never as an img", () => {
    const t = markdownToTree("![a cat](https://example.com/cat.png)\n");
    expect(find(t, "img")).toBeUndefined();
    expect(treeText(t)).toBe("a cat");
  });

  it("draws note links and unexpanded note embeds as chips with an open action", () => {
    const t = markdownToTree(`see [[${ID}|Part one]] and also ![[${ID}|Part two]] inline\n`, {
      linkState: () => "missing",
    });
    const json = JSON.stringify(t);
    expect(json).toContain("pr-notelink-missing");
    expect(treeText(t)).toBe("see Part one and also Part two inline");
  });

  it("draws an attachment embed as its name and defined labels as chips", () => {
    const t = markdownToTree("![[photo.png]] and [todo] but [other]\n", { labels: ["todo"] });
    expect(JSON.stringify(t)).toContain("pr-attachment");
    expect(JSON.stringify(t)).toContain("pr-label");
    expect(treeText(t)).toBe("photo.png and todo but [other]");
  });

  it("shows raw HTML as text and decodes common entities", () => {
    const t = markdownToTree("<div onclick=x>hi</div>\n\nA &amp; B\n");
    expect(find(t, "div")).toBeUndefined();
    expect(treeText(t)).toContain("<div onclick=x>");
    expect(treeText(t)).toContain("A & B");
  });
});
