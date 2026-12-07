import { describe, expect, it } from "vitest";
import { escapeLatex, markdownToBeamer } from "./beamer";

const body = (md: string, o = {}): string => markdownToBeamer(md, { standalone: false, ...o });

describe("beamer: structure", () => {
  it("level 2 is a frame, level 1 a section", () => {
    expect(body("# S\n\n## F\n\ntext")).toBe(
      "\\section{S}\n\n\\begin{frame}{F}\ntext\n\\end{frame}\n",
    );
  });
  it("frame and section levels are configurable", () => {
    const out = body("# A\n## B\n### C\ntext", { frameLevel: 3, sectionLevel: 1 });
    expect(out).toContain("\\section{A}");
    expect(out).toContain("\\subsection{B}");
    expect(out).toContain("\\begin{frame}{C}");
  });
  it("deeper headings are bold lines; frontmatter is ignored", () => {
    const out = body("---\ntitle: x\n---\n## F\n#### Deep\ntext");
    expect(out).toContain("\\textbf{Deep}");
    expect(out).not.toContain("title: x");
  });
  it("standalone output has a title frame and an empty date", () => {
    const out = markdownToBeamer("# T\n\n## F\nx", { title: "My deck" });
    expect(out).toContain("\\title{My deck}");
    expect(out).toContain("\\date{}");
    expect(out).toContain("\\titlepage");
    expect(out.trimEnd().endsWith("\\end{document}")).toBe(true);
  });
});

describe("beamer: inline", () => {
  it("emphasis, code, strike", () => {
    expect(body("**b** *i* _j_ ~~s~~ `c`")).toBe(
      "\\begin{frame}\n\\textbf{b} \\emph{i} \\emph{j} \\sout{s} \\texttt{c}\n\\end{frame}\n",
    );
  });
  it("escapes special characters outside math and code", () => {
    expect(escapeLatex("# $ % & ~ _ ^ \\ { }")).toBe(
      "\\# \\$ \\% \\& \\textasciitilde{} \\_ \\textasciicircum{} \\textbackslash{} \\{ \\}",
    );
    expect(body("50% & a_b")).toContain("50\\% \\& a\\_b");
  });
  it("passes math through", () => {
    const out = body("inline $x_1^2$ and\n\n$$a+b$$");
    expect(out).toContain("$x_1^2$");
    expect(out).toContain("$$a+b$$");
  });
  it("dollar amounts are not math", () => {
    expect(body("costs $5 and $6")).toContain("\\$5 and \\$6");
  });
  it("links and images", () => {
    expect(body("[t](https://a.b/c_d?x=1&y=2#f)")).toContain(
      "\\href{https://a.b/c_d?x=1\\&y=2\\#f}{t}",
    );
    expect(body("![[pic.png]]")).toContain("{attachments/pic.png}");
    expect(body("![a](img/x.png)")).toContain("{img/x.png}");
  });
  it("labels: colour, drop, text", () => {
    const o = { labelSet: ["todo"] };
    expect(markdownToBeamer("a [todo] b", o)).toContain("\\textcolor{pplabel}");
    expect(body("a [todo] b", { ...o, labels: "drop" })).not.toContain("todo");
    expect(body("a [todo] b", { ...o, labels: "text" })).toContain("{[}todo{]}");
    expect(body("a [other] b", o)).toContain("{[}other{]}");
  });
});

describe("beamer: blocks", () => {
  it("nested bullet, numbered and checkbox lists", () => {
    const out = body("## L\n- a\n  - b\n- [x] c\n- [ ] d\n\n1. x\n2. y");
    expect(out).toContain("\\begin{itemize}\n\\item a\n\\begin{itemize}\n\\item b\n\\end{itemize}");
    expect(out).toContain("\\item[$\\boxtimes$] c");
    expect(out).toContain("\\item[$\\square$] d");
    expect(out).toContain("\\begin{enumerate}\n\\item x\n\\item y\n\\end{enumerate}");
    expect(markdownToBeamer("- [x] a")).toContain("\\usepackage{amssymb}");
  });
  it("fenced code makes a fragile frame", () => {
    const out = body("## C\n```js\nlet a = '%';\n```");
    expect(out).toContain("\\begin{frame}[fragile]{C}");
    expect(out).toContain("\\begin{verbatim}\nlet a = '%';\n\\end{verbatim}");
    expect(body("```js\nx\n```", { codeEnv: "lstlisting" })).toContain(
      "\\begin{lstlisting}[language=js]",
    );
  });
  it("quotes and tables", () => {
    expect(body("> hi")).toContain("\\begin{quote}\nhi\n\\end{quote}");
    const t = body("| a | b |\n| :-- | --: |\n| 1 | 2 |");
    expect(t).toContain("\\begin{tabular}{lr}");
    expect(t).toContain("a & b \\\\");
    expect(t).toContain("1 & 2 \\\\");
  });
});

describe("beamer: Korean and overflow", () => {
  it("adds kotex only with Hangul", () => {
    expect(markdownToBeamer("## 안녕\n세계")).toContain("\\usepackage{kotex}");
    expect(markdownToBeamer("## Hello")).not.toContain("kotex");
  });
  it("splits long frames into (cont.) frames", () => {
    const out = body("## L\n- a\n- b\n- c\n- d\n- e", { maxFrameLines: 2 });
    expect(out.match(/\\begin\{frame\}/g)).toHaveLength(3);
    expect(out).toContain("{L (cont.)}");
  });
  it("splits long code between lines", () => {
    const out = body("## C\n```\n1\n2\n3\n```", { maxFrameLines: 2 });
    expect(out.match(/\\begin\{verbatim\}/g)).toHaveLength(2);
  });
});

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function balancedBraces(tex: string): boolean {
  const stripped = tex.replace(/\\begin\{(verbatim|lstlisting)\}[^]*?\\end\{\1\}/g, "");
  let d = 0;
  for (let i = 0; i < stripped.length; i++) {
    const c = stripped[i];
    if (c === "\\") i++;
    else if (c === "{") d++;
    else if (c === "}" && --d < 0) return false;
  }
  return d === 0;
}

describe("beamer: fuzz", () => {
  const atoms = [
    "# ",
    "## ",
    "### ",
    "- ",
    "  - ",
    "1. ",
    "> ",
    "```",
    "~~~",
    "|",
    "| - |",
    "**",
    "*",
    "_",
    "~~",
    "`",
    "$",
    "$$",
    "[",
    "]",
    "(",
    ")",
    "![",
    "[[",
    "]]",
    "\\",
    "{",
    "}",
    "%",
    "&",
    "#",
    "^",
    "<",
    ">",
    "\n",
    "\n\n",
    " ",
    "  ",
    "a",
    "word",
    "안녕",
    "x_1",
    "[x] ",
    "[ ] ",
    "https://a.b/c",
    "\\end{verbatim}",
    "\\begin{frame}",
    "---",
  ];
  it("never throws; braces balanced; begin/end paired", () => {
    const r = rng(20260101);
    for (let n = 0; n < 1500; n++) {
      let s = "";
      const len = 1 + Math.floor(r() * 40);
      for (let k = 0; k < len; k++) s += atoms[Math.floor(r() * atoms.length)] ?? "";
      const opts = {
        maxFrameLines: n % 3 === 0 ? 2 : 0,
        labelSet: ["a"],
        codeEnv: n % 5 === 0 ? "lstlisting" : "verbatim",
      } as const;
      const out = markdownToBeamer(s, opts);
      expect(balancedBraces(out), JSON.stringify(s)).toBe(true);
      const noCode = out.replace(/\\begin\{(verbatim|lstlisting)\}[^]*?\\end\{\1\}/g, "");
      const begins = [...noCode.matchAll(/\\begin\{(\w+)\}/g)].map((m) => m[1]);
      const ends = [...noCode.matchAll(/\\end\{(\w+)\}/g)].map((m) => m[1]);
      expect(begins.sort(), JSON.stringify(s)).toEqual(ends.sort());
      expect(markdownToBeamer(s, opts)).toBe(out);
    }
  });
});

describe("beamer: security", () => {
  it("code cannot close the frame or run LaTeX after it", () => {
    for (const env of ["verbatim", "lstlisting"] as const) {
      const out = body("## C\n```\n\\end{frame}\\input{secret}\nx \\end {frame}\n```", {
        codeEnv: env,
      });
      expect(out).not.toMatch(/\\end\s*\{frame\}\\input/);
      expect(out.match(/\\end\s*\{frame\}/g)).toHaveLength(1);
      expect(out.trimEnd().endsWith("\\end{frame}")).toBe(true);
      expect(out).toContain("\\end{ frame}\\input{secret}");
    }
  });
  const words = [
    "input",
    "include",
    "write",
    "immediate",
    "openout",
    "openin",
    "read",
    "catcode",
    "def",
    "gdef",
    "edef",
    "xdef",
    "let",
    "global",
    "csname",
    "expandafter",
    "endinput",
    "special",
    "newcommand",
    "renewcommand",
    "usepackage",
    "makeatletter",
    "write18",
    "directlua",
    "latelua",
    "luaexec",
    "primitive",
    "pdfprimitive",
    "scantokens",
    "detokenize",
    "unexpanded",
    "ifx",
    "begingroup",
    "foo",
  ];
  it.each(words)("math with \\%s becomes escaped text", (w) => {
    for (const md of [`a $\\${w}{x}$ b`, `a $$\\${w}{x}$$ b`, `## T $\\${w}{x}$\ntext`]) {
      const out = markdownToBeamer(md);
      expect(out).not.toMatch(new RegExp(`\\$[^\\n]*\\\\${w}`));
      expect(out).toContain(`\\textbackslash{}${w}`);
    }
  });
  it("blocks immediate write18, ^^ notation, unknown words and unlisted environments", () => {
    expect(body("$\\immediate\\write18{ls}$")).not.toMatch(/\$\\immediate/);
    expect(body("$x^^5cinput$")).not.toContain("$x^^");
    expect(body("$\\inputx$ ok")).not.toContain("$\\inputx$");
    const bad = [
      '\\directlua{io.open("x","w")}',
      "\\csname input\\endcsname{x}",
      "\\begin{filecontents}{a}x\\end{filecontents}",
      "\\begin{pmatrix} a \\end{bmatrix}",
      "\\begin{pmatrix} a",
      "a & b",
      "x # y",
      "a % c",
      "a ~ b",
      "\\[ x",
    ];
    for (const m of bad) {
      for (const md of [`a $${m}$ b`, `$$${m}$$`, `## T $${m}$\ntext`]) {
        const out = markdownToBeamer(md);
        expect(out).not.toContain(`$${m}$`);
      }
    }
  });
  const formulas = [
    "x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}",
    "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}",
    "\\int_0^\\infty e^{-x^2} \\, dx = \\frac{\\sqrt{\\pi}}{2}",
    "\\lim_{x \\to 0} \\frac{\\sin x}{x} = 1",
    "\\prod_{k=1}^{n} (1 + a_k)",
    "E = mc^2",
    "\\nabla \\cdot \\vec{E} = \\frac{\\rho}{\\epsilon_0}",
    "\\hat{x} + \\bar{y} + \\tilde{z} + \\dot{w}",
    "a \\leq b \\neq c \\approx d \\geq e",
    "\\mathbb{R}^n \\subseteq \\mathcal{C}",
    "\\left( \\frac{a}{b} \\right)^2",
    "\\Big[ x \\Big]",
    "\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}",
    "\\begin{bmatrix} 1 & 0 \\\\ 0 & 1 \\end{bmatrix}",
    "f(x) = \\begin{cases} x & x \\geq 0 \\\\ -x & x < 0 \\end{cases}",
    "\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}",
    "\\text{if } x \\in A \\quad \\forall y",
    "\\operatorname{argmax}_x \\mathrm{f}(x)",
    "\\partial_t u = \\Delta u; \\; \\alpha \\! \\beta",
    "\\mathbf{v} \\times \\mathbf{w} \\qquad \\log_2 n",
  ];
  it.each(formulas)("formula passes through unchanged: %s", (f) => {
    expect(markdownToBeamer(`a $${f}$ b`)).toContain(`$${f}$`);
    expect(markdownToBeamer(`$$${f}$$`)).toContain(`$$${f}$$`);
    expect(markdownToBeamer(`## T $${f}$\ntext`)).toContain(`$${f}$`);
  });
  it("only relative image paths with an image extension are kept", () => {
    const bad = [
      "../a.png",
      "a/../b.png",
      "/etc/x.png",
      "C:/x.png",
      "C:x.png",
      "http://e.x/a.png",
      "file:///x.png",
      "a.gif",
      "a.svg",
      "a.tex",
      "a|b.png",
      "x{y}.png",
    ];
    for (const b of bad) {
      const out = body(`![alt text](${b})`);
      expect(out).not.toContain("includegraphics");
      expect(out).toContain("alt text");
    }
    expect(body("![[../a.png]]")).not.toContain("includegraphics");
    expect(body("![[a/../b.png]]")).not.toContain("includegraphics");
    for (const ok of ["a.png", "d/a.JPG", "a.jpeg", "a.pdf", "a.eps"]) {
      expect(body(`![x](${ok})`)).toContain("includegraphics");
    }
  });
  it("href keeps _ and turns ^ into a percent escape", () => {
    expect(body("[t](https://a.b/c_d^e?x=1%2&y#f)")).toContain(
      "\\href{https://a.b/c_d\\%5Ee?x=1\\%2\\&y\\#f}{t}",
    );
    expect(body("[t](https://a.b/^^5cinput)")).not.toContain("^");
  });
  it("pathological input finishes quickly", () => {
    const n = 20000;
    const cases = [
      "*a ".repeat(n),
      "_a ".repeat(n),
      "[a ".repeat(n),
      "`a ".repeat(n),
      "$a ".repeat(n),
      "<a ".repeat(n),
      "![a](b ".repeat(n / 2),
      "*".repeat(n) + "a" + "*".repeat(n),
      "[".repeat(n),
      "**_".repeat(n) + "x" + "_**".repeat(n),
      "> ".repeat(n) + "x",
    ];
    const t0 = Date.now();
    for (const c of cases) expect(markdownToBeamer(c).length).toBeGreaterThan(0);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
  it("deep emphasis nesting is capped", () => {
    const d = 200;
    const out = body("*a **".repeat(d / 2) + "x" + "** a*".repeat(d / 2));
    expect(out.match(/\\emph\{/g)?.length ?? 0).toBeLessThanOrEqual(40);
  });
});
