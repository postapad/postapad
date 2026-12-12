import { describe, expect, it } from "vitest";
import { markdownParser } from "../src/editor/markdown";

interface Found {
  name: string;
  text: string;
}
const nodes = (src: string, ...want: string[]): Found[] => {
  const out: Found[] = [];
  markdownParser.parse(src).iterate({
    enter: (n) => {
      if (want.includes(n.name)) out.push({ name: n.name, text: src.slice(n.from, n.to) });
    },
  });
  return out;
};
const math = (src: string) => nodes(src, "InlineMath", "BlockMath").map((n) => n.text);

describe("math syntax", () => {
  it("reads inline and display spans", () => {
    expect(math("a $E=mc^2$ b")).toEqual(["$E=mc^2$"]);
    expect(math("a $$x_1 + y$$ b")).toEqual(["$$x_1 + y$$"]);
    expect(math("$x$이다")).toEqual(["$x$"]);
  });
  it("does not read prices, code, links or addresses", () => {
    expect(math("$5 and $6")).toEqual([]);
    expect(math("$5/$6")).toEqual([]);
    expect(math("`$x$`")).toEqual([]);
    expect(math("[[ID|$x$]]")).toEqual([]);
    expect(math("https://a.b/$x$")).toEqual([]);
    expect(math("\\$x$")).toEqual([]);
  });
  it("does not parse emphasis inside math", () => {
    expect(nodes("$a*b*c$", "Emphasis")).toEqual([]);
  });
  it("reads a $$ line pair as a block, unclosed as text", () => {
    expect(math("intro\n\n$$\n\\int_0^1 x\\,dx\n$$\n\nafter")).toEqual([
      "$$\n\\int_0^1 x\\,dx\n$$",
    ]);
    expect(nodes("$$\na\n=\nb\n$$", "BlockMath")).toHaveLength(1);
    expect(nodes("$$\nx\n\ny", "BlockMath")).toEqual([]);
  });
});
