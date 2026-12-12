import { describe, expect, it } from "vitest";
import { markdownToTree, treeText, type RenderNode } from "../src/render/tree";
import { computeFullPreview } from "../src/editor/full/full-model";
import { computeLivePreview } from "../src/editor/live-preview";

const find = (
  nodes: readonly RenderNode[],
  f: (n: Extract<RenderNode, { t: "el" }>) => boolean,
): RenderNode[] => {
  const out: RenderNode[] = [];
  const walk = (n: RenderNode): void => {
    if (n.t !== "el") return;
    if (f(n)) out.push(n);
    n.kids.forEach(walk);
  };
  nodes.forEach(walk);
  return out;
};
const maths = (src: string, math = true) =>
  find(markdownToTree(src, { math }), (n) => n.attrs?.["data-math"] !== undefined);

describe("math in the render tree", () => {
  it("marks inline, display and block math, keeping the source as text", () => {
    const m = maths("a $E=mc^2$ b $$x$$\n\n$$\n\\int x\n$$");
    expect(m.map((n) => (n.t === "el" ? n.attrs?.["data-math"] : ""))).toEqual([
      "inline",
      "display",
      "display",
    ]);
    expect(m.map((n) => (n.t === "el" ? n.attrs?.["data-tex"] : ""))).toEqual([
      "E=mc^2",
      "x",
      "\n\\int x\n",
    ]);
    expect(treeText(markdownToTree("a $E=mc^2$ b", { math: true }))).toBe("a $E=mc^2$ b");
  });
  it("leaves prices, code, links as text", () => {
    for (const s of [
      "$5 and $6",
      "$5/$6",
      "`$x$`",
      "[[ID|$x$]]",
      "https://a.b/$x$",
      "$$\nunclosed",
    ])
      expect(maths(s)).toEqual([]);
  });
  it("draws nothing as math when switched off", () => {
    expect(maths("$x$", false)).toEqual([]);
    expect(maths("$$\nx\n$$", false)).toEqual([]);
  });
  it("labels and emphasis inside math are not drawn", () => {
    const tree = markdownToTree("$a*b*c [x]$", { math: true, labels: ["x"] });
    expect(find(tree, (n) => n.tag === "em" || n.cls === "pr-label")).toEqual([]);
  });
});

describe("math in the editor models", () => {
  const specs = (text: string, sel: { from: number; to: number }[] = []) =>
    computeLivePreview(text, sel, undefined, [], undefined, { math: true }).filter(
      (s) => s.type === "math",
    );
  it("draws a formula unless the selection touches it", () => {
    const t = "a $x$ b";
    expect(specs(t)).toHaveLength(1);
    expect(specs(t, [{ from: 3, to: 3 }])).toHaveLength(0);
    expect(specs(t, [{ from: 0, to: 0 }])).toHaveLength(1);
  });
  it("is off without the option and never in the frontmatter", () => {
    expect(
      computeLivePreview("$x$", [], undefined, [], undefined, {}).some((s) => s.type === "math"),
    ).toBe(false);
    expect(specs("---\nid: $x$\n---\n$y$")).toHaveLength(1);
  });
  it("draws a $$ block over whole lines", () => {
    const t = "p\n\n$$\nx\n$$\n";
    const [s] = specs(t);
    expect(s).toMatchObject({ type: "math", block: true, display: true, from: 3, to: 10 });
  });
  it("full mode draws it whatever the caret does, except the revealed one", () => {
    const t = "a $x$ b";
    const on = (revealed: { from: number; to: number } | null) =>
      computeFullPreview(t, undefined, [], undefined, { math: true, revealed }).filter(
        (s) => s.type === "math",
      );
    expect(on(null)).toHaveLength(1);
    expect(on({ from: 2, to: 5 })).toHaveLength(0);
  });
});
