import { describe, expect, it } from "vitest";
import { findMath, findMathBlockEnd, inLinkContext, matchInlineMath } from "./math";

const texOf = (s: string): string[] => findMath(s).map((m) => m.tex);

describe("matchInlineMath", () => {
  it("reads inline and display spans", () => {
    expect(matchInlineMath("$E=mc^2$", 0)).toMatchObject({ to: 8, tex: "E=mc^2", display: false });
    expect(matchInlineMath("$$x$$", 0)).toMatchObject({ to: 5, tex: "x", display: true });
    expect(matchInlineMath("$x$이다", 0)?.tex).toBe("x");
  });
  it("leaves prices and spaced dollars as text", () => {
    expect(matchInlineMath("$5 and $6", 0)).toBeNull();
    expect(matchInlineMath("$5/$6", 0)).toBeNull();
    expect(matchInlineMath("가격은 $5이고", 4)).toBeNull();
    expect(matchInlineMath("$ x$", 0)).toBeNull();
    expect(matchInlineMath("$$ $$", 0)).toBeNull();
    expect(matchInlineMath("$a\n\nb$", 0)).toBeNull();
    expect(matchInlineMath("$6 and `$x$`", 0)).toBeNull();
  });
  it("treats an escaped dollar as a literal", () => {
    expect(matchInlineMath("$a\\$b$", 0)?.tex).toBe("a\\$b");
  });
});

describe("findMath", () => {
  it("skips code, links and addresses", () => {
    expect(findMath("`$x$` and [[ID|$x$]] and https://a.b/$x$ and [t](https://a.b/$x$)")).toEqual(
      [],
    );
    expect(findMath("```\n$x$\n```\n")).toEqual([]);
    expect(findMath("\\$x$")).toEqual([]);
  });
  it("finds spans among text", () => {
    expect(texOf("a $x$ b $y$ c")).toEqual(["x", "y"]);
    expect(texOf("price $5 and $6, then $z$")).toEqual(["z"]);
  });
  it("reads a $$ line pair as a display block, unclosed stays text", () => {
    const m = findMath("$$\n\\int_0^1 x\\,dx\n$$\n");
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ block: true, display: true, tex: "\\int_0^1 x\\,dx" });
    expect(findMath("$$\nx\n\ny")).toEqual([]);
  });
});

describe("helpers", () => {
  it("detects link context", () => {
    expect(inLinkContext("[[ID|$x$]]", 5)).toBe(true);
    expect(inLinkContext("[a](https://b/$x$)", 13)).toBe(true);
    expect(inLinkContext("a $x$", 2)).toBe(false);
  });
  it("finds a block end", () => {
    expect(findMathBlockEnd("$$\nx\n$$", 2)).toBe(7);
    expect(findMathBlockEnd("$$\nx\n", 2)).toBe(-1);
    expect(findMathBlockEnd("$$\nx\n    $$", 2)).toBe(-1);
    expect(findMathBlockEnd("$$\nx\n> $$", 2)).toBe(-1);
    expect(matchInlineMath("$$a`b$$", 0)).toBeNull();
    expect(matchInlineMath("$$ $$", 0)).toBeNull();
  });
});
