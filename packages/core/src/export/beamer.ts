// Deterministic Markdown -> LaTeX Beamer converter. Pure and DOM-free; the output never depends on the UI language
// or the clock (docs/BEAMER.md). Frontmatter is ignored.
import { deriveTitle } from "../content/title";
import { splitNoteSource } from "../format/parse";

export interface BeamerOptions {
  /** Heading level that becomes a frame (default 2). Deeper headings become bold lines inside the frame. */
  frameLevel?: number;
  /** Heading level that becomes a section (default 1; 0 = no sections). Levels between it and the frame level become subsections. */
  sectionLevel?: number;
  /** Document title; defaults to the title derived from the note. Empty string = no title frame. */
  title?: string;
  author?: string;
  /** Beamer theme name, for example `Madrid`. Ignored unless it is letters only. */
  theme?: string;
  /** `[label]` handling: small coloured text (default), dropped, or plain text. Only names in `labelSet` are labels. */
  labels?: "color" | "drop" | "text";
  labelSet?: readonly string[];
  /** Split a frame whose content passes this many lines into "(cont.)" frames. 0 or less = never. */
  maxFrameLines?: number;
  contLabel?: string;
  codeEnv?: "verbatim" | "lstlisting";
  /** Folder the attachment names are resolved against in `\includegraphics`. */
  attachmentDir?: string;
  /** A full document (default) or only the frames. */
  standalone?: boolean;
}

interface Ctx {
  labels: "color" | "drop" | "text";
  labelSet: Set<string>;
  codeEnv: "verbatim" | "lstlisting";
  attachmentDir: string;
  strike: boolean;
  check: boolean;
  labelColor: boolean;
  plain: boolean;
  /** Remaining scan work for the inline text being converted; keeps unmatched markers linear. */
  budget: number;
}

const MAX_DEPTH = 32;

/** A block of frame content. `atoms` lets an overflowing frame split it between lines or items. */
interface Unit {
  tex: string;
  weight: number;
  fragile: boolean;
  atoms?: { w: number; tex: string }[];
  wrap?: (atoms: string[], start: number) => string;
}

const HANGUL = /[\u1100-\u11FF\u3130-\u318F\uA960-\uA97F\uAC00-\uD7FF]/;
const IMAGE = /\.(png|jpe?g|pdf|eps)$/i;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

const ESC: Record<string, string> = {
  "\\": "\\textbackslash{}",
  "{": "\\{",
  "}": "\\}",
  "#": "\\#",
  $: "\\$",
  "%": "\\%",
  "&": "\\&",
  _: "\\_",
  "~": "\\textasciitilde{}",
  "^": "\\textasciicircum{}",
  "<": "\\textless{}",
  ">": "\\textgreater{}",
  "|": "\\textbar{}",
  "[": "{[}",
  "]": "{]}",
};

export function escapeLatex(s: string): string {
  return s.replace(CONTROL, "").replace(/[\\{}#$%&_~^<>|[\]]/g, (c) => ESC[c] ?? c);
}

const PUNCT = /[!-/:-@[-`{-~]/;
const isWord = (c: string | undefined): boolean => c !== undefined && /[\p{L}\p{N}]/u.test(c);
const isSpace = (c: string | undefined): boolean => c === undefined || /\s/.test(c);

function balanced(s: string): boolean {
  let d = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") i++;
    else if (c === "{") d++;
    else if (c === "}" && --d < 0) return false;
  }
  return d === 0;
}

// Only these control words are allowed inside math. Anything else (engine primitives, Lua, file access, macro
// definition, catcode changes, unknown packages) makes the whole span fall back to escaped text, so an unlisted word
// can never reach the TeX engine.
const words = (s: string): string[] => s.split(/\s+/).filter(Boolean);
const MATH_WORDS = new Set<string>([
  // Greek
  ...words(`alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi pi varpi rho
    varrho sigma varsigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi
    Omega`),
  // operators, relations, arrows, symbols
  ...words(`cdot cdots ldots dots vdots ddots times div pm mp ast star circ bullet oplus ominus otimes oslash odot cap
    cup setminus wedge vee land lor lnot neg leq le geq ge neq ne approx sim simeq cong equiv propto ll gg prec succ
    preceq succeq subset supset subseteq supseteq in notin ni emptyset varnothing forall exists nexists infty partial
    nabla angle perp parallel mid ell hbar Re Im aleph prime top bot
    leftarrow rightarrow leftrightarrow Leftarrow Rightarrow Leftrightarrow uparrow downarrow mapsto to gets
    longrightarrow longleftarrow longleftrightarrow Longrightarrow Longleftarrow Longleftrightarrow iff implies
    langle rangle lbrace rbrace lceil rceil lfloor rfloor lvert rvert lVert rVert vert Vert backslash`),
  // functions and big operators
  ...words(`frac dfrac tfrac binom sqrt sum prod coprod int iint iiint oint bigcup bigcap bigoplus bigotimes bigvee
    bigwedge lim limsup liminf max min sup inf log ln lg exp sin cos tan cot sec csc arcsin arccos arctan sinh cosh
    tanh det dim ker deg gcd arg Pr hom mod bmod pmod limits nolimits overline underline overbrace underbrace
    stackrel overset underset`),
  // sizing, fonts, text
  ...words(`left right big Big bigg Bigg bigl bigr Bigl Bigr biggl biggr Biggl Biggr mathbb mathrm mathbf mathit
    mathcal mathsf mathtt mathfrak boldsymbol text textrm textbf textit operatorname displaystyle textstyle
    scriptstyle scriptscriptstyle`),
  // accents
  ...words(`hat bar vec tilde dot ddot widehat widetilde check breve acute grave`),
  // spacing
  ...words(`quad qquad`),
]);
const MATH_SYMBOLS = new Set(["\\", ",", ";", "!", ":", "{", "}", "|", "%", "#", "&", "_", "$"]);
const MATH_ENVS = new Set([
  "matrix",
  "pmatrix",
  "bmatrix",
  "Bmatrix",
  "vmatrix",
  "Vmatrix",
  "cases",
  "aligned",
]);

/** Allow-list check of one math span (without its `$` delimiters). */
function mathAllowed(m: string): boolean {
  const envs: string[] = [];
  for (let i = 0; i < m.length; i++) {
    const c = m[i]!;
    if (c === "\\") {
      const word = /^[A-Za-z]+/.exec(m.slice(i + 1))?.[0];
      if (word === undefined) {
        const sym = m[i + 1];
        if (sym === undefined || !MATH_SYMBOLS.has(sym)) return false;
        i++;
        continue;
      }
      i += word.length;
      if (word === "begin" || word === "end") {
        const env = /^\{([A-Za-z]+)\}/.exec(m.slice(i + 1));
        if (!env || !MATH_ENVS.has(env[1]!)) return false;
        i += env[0].length;
        if (word === "begin") envs.push(env[1]!);
        else if (envs.pop() !== env[1]) return false;
        continue;
      }
      if (!MATH_WORDS.has(word)) return false;
      continue;
    }
    if (c === "#" || c === "%" || c === "~" || c === "`" || c === '"') return false;
    if (c === "^" && m[i + 1] === "^") return false;
    if (c === "&" && envs.length === 0) return false;
    if (c < " " && c !== "\t") return false;
  }
  return envs.length === 0;
}

function safeMath(m: string): boolean {
  if (m.trim() === "" || /\n\s*\n/.test(m)) return false;
  return mathAllowed(m) && balanced(m);
}

function urlText(u: string): string {
  return u
    .trim()
    .replace(CONTROL, "")
    .replace(/[{}\\]/g, "")
    .replace(/\s/g, "%20")
    .replace(/\$/g, "%24")
    .replace(/\^/g, "%5E")
    .replace(/[%#&]/g, (c) => `\\${c}`);
}

function pathText(p: string): string {
  return p.replace(CONTROL, "").replace(/[{}\\%#$&^~]/g, "_");
}

const AUTOLINK = /<((?:https?|mailto):[^\s<>]+)>/iy;
const TICKS = /`+/y;
function tickRun(s: string, at: number): string {
  TICKS.lastIndex = at;
  return TICKS.exec(s)![0];
}

/** `indexOf` that charges the scanned distance to the budget and gives up once it is spent. */
function indexOfBudget(s: string, needle: string, from: number, ctx: Ctx): number {
  if (ctx.budget < 0) return -1;
  const at = s.indexOf(needle, from);
  ctx.budget -= (at < 0 ? s.length : at) - from;
  return at;
}

function findClose(s: string, from: number, delim: string, ctx: Ctx): number {
  for (let j = from; j < s.length; j++) {
    if (--ctx.budget < 0) return -1;
    const c = s[j];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "`") {
      const run = tickRun(s, j);
      const end = indexOfBudget(s, run, j + run.length, ctx);
      if (end >= 0) j = end + run.length - 1;
      else j += run.length - 1;
      continue;
    }
    if (!s.startsWith(delim, j)) continue;
    if (delim.length === 1 && s[j + 1] === delim) {
      if (delim === "*") {
        j++;
        continue;
      }
      continue;
    }
    if (j === from || isSpace(s[j - 1])) continue;
    if (delim.startsWith("_") && isWord(s[j + delim.length])) continue;
    return j;
  }
  return -1;
}

function closingBracket(s: string, open: number, ctx: Ctx): number {
  let d = 0;
  for (let j = open; j < s.length; j++) {
    if (--ctx.budget < 0) return -1;
    const c = s[j];
    if (c === "\\") j++;
    else if (c === "[") d++;
    else if (c === "]" && --d === 0) return j;
  }
  return -1;
}

/** A relative path with no `..` segment, no scheme, no drive and an image extension. */
function safeImagePath(name: string): boolean {
  if (!IMAGE.test(name) || !/^[\p{L}\p{N} ._\-/()+@=]+$/u.test(name)) return false;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(name) || name.startsWith("/")) return false;
  return !name.split("/").some((seg) => seg === ".." || seg === "");
}

function image(name: string, alt: string, ctx: Ctx, external: boolean): string {
  if (ctx.plain) return "";
  const dir = pathText(ctx.attachmentDir);
  if (!safeImagePath(name)) return escapeLatex(alt);
  const p = external ? pathText(name) : `${dir}/${pathText(name)}`;
  return `\\includegraphics[width=\\linewidth,height=0.6\\textheight,keepaspectratio]{${p}}`;
}

/** Converts inline Markdown to LaTeX. Never emits unbalanced braces. */
function inline(s: string, ctx: Ctx, depth = 0): string {
  if (depth === 0) ctx.budget = 64 * s.length + 4096;
  let out = "";
  let buf = "";
  const flush = (): void => {
    out += escapeLatex(buf);
    buf = "";
  };
  const emit = (tex: string): void => {
    flush();
    out += tex;
  };
  for (let i = 0; i < s.length;) {
    const c = s[i]!;
    if (c === "\\") {
      const n = s[i + 1];
      if (n === "\n") {
        emit(ctx.plain ? " " : "\\\\ ");
        i += 2;
      } else if (n !== undefined && PUNCT.test(n)) {
        buf += n;
        i += 2;
      } else {
        buf += c;
        i++;
      }
      continue;
    }
    if (c === "`") {
      const run = tickRun(s, i);
      const end = indexOfBudget(s, run, i + run.length, ctx);
      if (end > i + run.length) {
        let code = s.slice(i + run.length, end).replace(/\n/g, " ");
        if (/^ .*[^ ].* $/.test(code)) code = code.slice(1, -1);
        emit(`\\texttt{${escapeLatex(code)}}`);
        i = end + run.length;
        continue;
      }
      buf += run;
      i += run.length;
      continue;
    }
    if (c === "$") {
      const dbl = s[i + 1] === "$";
      const open = dbl ? 2 : 1;
      let end = -1;
      for (let j = i + open; j < s.length && ctx.budget-- > 0; j++) {
        if (s[j] === "\\") j++;
        else if (s[j] === "$" && (!dbl || s[j + 1] === "$")) {
          end = j;
          break;
        }
      }
      if (end > i + open) {
        const m = s.slice(i + open, end).replace(/\n/g, " ");
        const ok = dbl
          ? true
          : !isSpace(m[0]) && !isSpace(m[m.length - 1]) && !/\d/.test(s[end + 1] ?? "");
        if (ok && safeMath(m)) {
          emit(dbl ? `$$${m}$$` : `$${m}$`);
          i = end + open;
          continue;
        }
      }
      buf += "$";
      i++;
      continue;
    }
    if (s.startsWith("![[", i) || s.startsWith("[[", i)) {
      const emb = c === "!";
      const from = i + (emb ? 3 : 2);
      const end = indexOfBudget(s, "]]", from, ctx);
      const body = end > from ? s.slice(from, end) : "";
      if (end > from && !body.includes("[") && !body.includes("\n")) {
        if (emb && IMAGE.test(body)) emit(image(body, body, ctx, false));
        else if (!emb) {
          const bar = body.indexOf("|");
          buf += bar >= 0 ? body.slice(bar + 1) : body;
          flush();
        } else if (!ctx.plain) buf += body;
        i = end + 2;
        continue;
      }
    }
    if (c === "!" && s[i + 1] === "[") {
      const cb = closingBracket(s, i + 1, ctx);
      if (cb > 0 && s[cb + 1] === "(") {
        const pe = indexOfBudget(s, ")", cb + 2, ctx);
        if (pe > 0) {
          const src =
            s
              .slice(cb + 2, pe)
              .trim()
              .split(/\s+/)[0] ?? "";
          if (src) {
            emit(image(src, s.slice(i + 2, cb), ctx, true));
            i = pe + 1;
            continue;
          }
        }
      }
    }
    if (c === "[" && depth < MAX_DEPTH) {
      const cb = closingBracket(s, i, ctx);
      if (cb > 0) {
        const text = s.slice(i + 1, cb);
        if (s[cb + 1] === "(") {
          let d = 0;
          let pe = -1;
          for (let j = cb + 1; j < s.length && ctx.budget-- > 0; j++) {
            if (s[j] === "(") d++;
            else if (s[j] === ")" && --d === 0) {
              pe = j;
              break;
            }
          }
          if (pe > 0) {
            const url =
              s
                .slice(cb + 2, pe)
                .trim()
                .split(/\s+/)[0] ?? "";
            const label = inline(text, ctx, depth + 1);
            if (ctx.plain || url === "") emit(label);
            else emit(`\\href{${urlText(url)}}{${label}}`);
            i = pe + 1;
            continue;
          }
        } else if (ctx.labelSet.has(text.normalize("NFC")) && text !== "") {
          if (ctx.labels === "color" && !ctx.plain) {
            ctx.labelColor = true;
            emit(`{\\small\\textcolor{pplabel}{${escapeLatex(`[${text}]`)}}}`);
          } else if (ctx.labels !== "drop") emit(escapeLatex(`[${text}]`));
          i = cb + 1;
          continue;
        }
      }
    }
    if (c === "<") {
      AUTOLINK.lastIndex = i;
      const m = AUTOLINK.exec(s);
      if (m) {
        const u = m[1]!;
        emit(ctx.plain ? escapeLatex(u) : `\\href{${urlText(u)}}{${escapeLatex(u)}}`);
        i += m[0].length;
        continue;
      }
    }
    if (c === "*" || c === "_" || c === "~") {
      let delim = "";
      if (c === "~") delim = s.startsWith("~~", i) ? "~~" : "";
      else delim = s.startsWith(c + c, i) ? c + c : c;
      const left = s[i - 1];
      const after = s[i + delim.length];
      const canOpen =
        depth < MAX_DEPTH && delim !== "" && !isSpace(after) && !(c === "_" && isWord(left));
      if (canOpen) {
        const end = findClose(s, i + delim.length, delim, ctx);
        if (end > 0) {
          const inner = inline(s.slice(i + delim.length, end), ctx, depth + 1);
          if (c === "~") {
            ctx.strike = true;
            emit(`\\sout{${inner}}`);
          } else emit(delim.length === 2 ? `\\textbf{${inner}}` : `\\emph{${inner}}`);
          i = end + delim.length;
          continue;
        }
      }
      buf += delim === "" ? c : delim.length === 2 && canOpen ? delim : c;
      i += delim === "" ? 1 : 1;
      continue;
    }
    buf += c;
    i++;
  }
  flush();
  return out;
}

// ---- blocks ----

const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^`\s]*)[^`]*$/;
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*)|[ \t]*)$/;
const QUOTE = /^ {0,3}>/;
const isBlank = (l: string): boolean => l.trim() === "";

function splitRow(line: string): string[] {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  let tick = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (c === "\\" && t[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (c === "`") {
      tick = !tick;
      cur += c;
    } else if (c === "|" && !tick) {
      cells.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

const isDelimRow = (l: string): boolean =>
  l.includes("-") && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(l) && l.includes("|");

function startsBlock(lines: string[], i: number): boolean {
  const l = lines[i]!;
  return (
    HEADING.test(l) ||
    FENCE.test(l) ||
    HR.test(l) ||
    QUOTE.test(l) ||
    ITEM.test(l) ||
    (l.includes("|") && i + 1 < lines.length && isDelimRow(lines[i + 1]!))
  );
}

interface Item {
  indent: number;
  ordered: boolean;
  text: string;
  children: Item[];
}

function itemMark(text: string, ctx: Ctx): { mark: string; text: string } {
  const m = /^\[([ xX])\](?:[ \t]+|$)/.exec(text);
  if (!m) return { mark: "", text };
  ctx.check = true;
  return {
    mark: m[1] === " " ? "[$\\square$] " : "[$\\boxtimes$] ",
    text: text.slice(m[0].length),
  };
}

function renderItems(items: Item[], ctx: Ctx, depth: number): string[] {
  const out: string[] = [];
  for (const it of items) {
    const { mark, text } = itemMark(it.text.replace(/\n[ \t]*/g, "\n"), ctx);
    let tex = `\\item${mark ? mark : " "}${inline(text, ctx)}`;
    if (it.children.length > 0) {
      if (depth >= 3) {
        out.push(tex, ...renderItems(it.children, ctx, depth));
        continue;
      }
      tex += `\n${renderLists(it.children, ctx, depth + 1)}`;
    }
    out.push(tex);
  }
  return out;
}

function env(ordered: boolean, body: string, start = 0): string {
  const name = ordered ? "enumerate" : "itemize";
  const set = ordered && start > 0 ? `\\setcounter{enumi}{${start}}\n` : "";
  return `\\begin{${name}}\n${set}${body}\n\\end{${name}}`;
}

function renderLists(items: Item[], ctx: Ctx, depth: number): string {
  const parts: string[] = [];
  for (let i = 0; i < items.length;) {
    let j = i;
    while (j < items.length && items[j]!.ordered === items[i]!.ordered) j++;
    parts.push(env(items[i]!.ordered, renderItems(items.slice(i, j), ctx, depth).join("\n")));
    i = j;
  }
  return parts.join("\n");
}

function countLines(it: Item): number {
  return 1 + it.text.split("\n").length - 1 + it.children.reduce((n, c) => n + countLines(c), 0);
}

function parseList(lines: string[], start: number, ctx: Ctx): { unit: Unit; next: number } {
  const roots: Item[] = [];
  const stack: Item[] = [];
  let i = start;
  while (i < lines.length) {
    const l = lines[i]!;
    const m = ITEM.exec(l);
    if (m) {
      if (HR.test(l)) break;
      const indent = m[1]!.length;
      const it: Item = {
        indent,
        ordered: /\d/.test(m[2]!),
        text: m[3] ?? "",
        children: [],
      };
      while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop();
      if (stack.length === 0) roots.push(it);
      else stack[stack.length - 1]!.children.push(it);
      stack.push(it);
      i++;
      continue;
    }
    if (isBlank(l)) {
      let k = i;
      while (k < lines.length && isBlank(lines[k]!)) k++;
      if (
        k < lines.length &&
        (ITEM.test(lines[k]!) || /^ {2,}\S/.test(lines[k]!)) &&
        !HR.test(lines[k]!)
      ) {
        i = k;
        continue;
      }
      break;
    }
    if (/^ {2,}\S/.test(l) && stack.length > 0 && !startsBlock(lines, i)) {
      const top = stack[stack.length - 1]!;
      top.text += `\n${l.trim()}`;
      i++;
      continue;
    }
    if (!/^\s/.test(l) && stack.length > 0 && !startsBlock(lines, i)) {
      const top = stack[stack.length - 1]!;
      top.text += `\n${l.trim()}`;
      i++;
      continue;
    }
    break;
  }
  // Top-level groups of the same kind are the split points.
  const groups: Item[][] = [];
  for (const r of roots) {
    const g = groups[groups.length - 1];
    if (g?.[0]?.ordered === r.ordered) g.push(r);
    else groups.push([r]);
  }
  const tex = renderLists(roots, ctx, 0);
  const weight = roots.reduce((n, r) => n + countLines(r), 0);
  const unit: Unit = { tex, weight, fragile: false };
  if (groups.length === 1) {
    const g = groups[0]!;
    const ordered = g[0]!.ordered;
    unit.atoms = g.map((r) => ({ w: countLines(r), tex: renderItems([r], ctx, 0).join("\n") }));
    unit.wrap = (atoms, s) => env(ordered, atoms.join("\n"), s);
  }
  return { unit, next: i };
}

function codeUnit(code: string[], lang: string, ctx: Ctx): Unit {
  const name = ctx.codeEnv;
  // Any `\\end{` could close the frame or the code environment, not only the matching one.
  const safe = (l: string): string => l.replace(CONTROL, "").replace(/\\end\s*\{/g, "\\end{ ");
  const opt =
    name === "lstlisting" && /^[A-Za-z][A-Za-z0-9+]*$/.test(lang) ? `[language=${lang}]` : "";
  const wrap = (ls: string[]): string => `\\begin{${name}}${opt}\n${ls.join("\n")}\n\\end{${name}}`;
  const lines = code.map(safe);
  return {
    tex: wrap(lines),
    weight: Math.max(1, lines.length),
    fragile: true,
    atoms: lines.map((l) => ({ w: 1, tex: l })),
    wrap: (atoms) => wrap(atoms),
  };
}

function tableUnit(rows: string[][], aligns: string[], ctx: Ctx): Unit {
  const n = aligns.length;
  const fix = (r: string[]): string[] =>
    Array.from({ length: n }, (_, k) => inline(r[k] ?? "", ctx)).map((c) => c);
  const body = rows.map((r) => `${fix(r).join(" & ")} \\\\`);
  const head = body[0]!;
  const tex = `\\begin{tabular}{${aligns.join("")}}\n\\hline\n${head}\n\\hline\n${body
    .slice(1)
    .join("\n")}${body.length > 1 ? "\n" : ""}\\hline\n\\end{tabular}`;
  return { tex, weight: rows.length + 1, fragile: false };
}

function renderUnits(units: Unit[]): string {
  return units.map((u) => u.tex).join("\n\n");
}

interface Heading {
  level: number;
  text: string;
}
type Piece = { kind: "heading"; h: Heading } | { kind: "unit"; u: Unit };

function parse(lines: string[], ctx: Ctx, headings: boolean, quoteDepth = 0): Piece[] {
  const out: Piece[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i]!;
    if (isBlank(l)) {
      i++;
      continue;
    }
    const f = FENCE.exec(l);
    if (f) {
      const mark = f[1]!;
      const code: string[] = [];
      i++;
      while (i < lines.length) {
        const cl = lines[i]!;
        const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(cl);
        if (close && mark.startsWith(close[1]![0]!) && close[1]!.length >= mark.length) {
          i++;
          break;
        }
        code.push(cl);
        i++;
      }
      out.push({ kind: "unit", u: codeUnit(code, f[2] ?? "", ctx) });
      continue;
    }
    const h = HEADING.exec(l);
    if (h && headings) {
      out.push({ kind: "heading", h: { level: h[1]!.length, text: h[2] ?? "" } });
      i++;
      continue;
    }
    if (h) {
      const text = inline(h[2] ?? "", ctx);
      out.push({ kind: "unit", u: { tex: `\\textbf{${text}}`, weight: 1, fragile: false } });
      i++;
      continue;
    }
    if (HR.test(l)) {
      i++;
      continue;
    }
    if (QUOTE.test(l) && quoteDepth < MAX_DEPTH) {
      const q: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) {
        q.push(lines[i]!.replace(/^ {0,3}> ?/, ""));
        i++;
      }
      const inner = parse(q, ctx, false, quoteDepth + 1).flatMap((p) =>
        p.kind === "unit" ? [p.u] : [],
      );
      out.push({
        kind: "unit",
        u: {
          tex: `\\begin{quote}\n${renderUnits(inner)}\n\\end{quote}`,
          weight: inner.reduce((n, u) => n + u.weight, 0) || 1,
          fragile: inner.some((u) => u.fragile),
        },
      });
      continue;
    }
    if (ITEM.test(l)) {
      const { unit, next } = parseList(lines, i, ctx);
      out.push({ kind: "unit", u: unit });
      i = next;
      continue;
    }
    if (l.includes("|") && i + 1 < lines.length && isDelimRow(lines[i + 1]!)) {
      const head = splitRow(l);
      const aligns = splitRow(lines[i + 1]!).map((d) =>
        d.startsWith(":") ? (d.endsWith(":") ? "c" : "l") : d.endsWith(":") ? "r" : "l",
      );
      while (aligns.length < head.length) aligns.push("l");
      aligns.length = head.length;
      const rows = [head];
      i += 2;
      while (i < lines.length && !isBlank(lines[i]!) && lines[i]!.includes("|")) {
        rows.push(splitRow(lines[i]!));
        i++;
      }
      out.push({ kind: "unit", u: tableUnit(rows, aligns, ctx) });
      continue;
    }
    const raw: string[] = [l];
    i++;
    while (i < lines.length && !isBlank(lines[i]!) && !startsBlock(lines, i)) {
      raw.push(lines[i]!);
      i++;
    }
    const para = raw.map((r) => r.trim());
    const joined = para
      .map((p, k) => (k < para.length - 1 && / {2,}$/.test(raw[k]!) ? p + "\\" : p))
      .join("\n");
    const tex = inline(joined, ctx);
    out.push({ kind: "unit", u: { tex, weight: para.length, fragile: false } });
  }
  return out;
}

interface Frame {
  title: string;
  units: Unit[];
}

/** Packs units into frames of at most `max` lines (0 = one frame); splits lists and code between items or lines. */
function pack(title: string, units: Unit[], max: number, cont: string): Frame[] {
  if (max <= 0) return [{ title, units }];
  const frames: Frame[] = [];
  let cur: Unit[] = [];
  let used = 0;
  const next = (): void => {
    frames.push({ title: frames.length === 0 ? title : `${title} ${cont}`.trim(), units: cur });
    cur = [];
    used = 0;
  };
  for (const u of units) {
    if (used + u.weight <= max || (u.weight > max && !u.atoms && used === 0)) {
      cur.push(u);
      used += u.weight;
      continue;
    }
    if (!u.atoms || !u.wrap) {
      if (used > 0) next();
      cur.push(u);
      used += u.weight;
      continue;
    }
    let chunk: string[] = [];
    let w = 0;
    let startIdx = 0;
    let idx = 0;
    const closeChunk = (): void => {
      if (chunk.length === 0) return;
      cur.push({ tex: u.wrap!(chunk, startIdx), weight: w, fragile: u.fragile });
      used += w;
      chunk = [];
      w = 0;
    };
    for (const a of u.atoms) {
      if (used + w + a.w > max && (chunk.length > 0 || used > 0)) {
        closeChunk();
        next();
        startIdx = idx;
      }
      chunk.push(a.tex);
      w += a.w;
      idx++;
    }
    closeChunk();
  }
  if (cur.length > 0 || frames.length === 0) next();
  return frames;
}

function frameTex(f: Frame): string {
  const fragile = f.units.some((u) => u.fragile);
  const opt = fragile ? "[fragile]" : "";
  const title = f.title === "" ? "" : `{${f.title}}`;
  const body = renderUnits(f.units);
  return `\\begin{frame}${opt}${title}\n${body === "" ? "" : `${body}\n`}\\end{frame}`;
}

export function markdownToBeamer(markdown: string, options: BeamerOptions = {}): string {
  const clampLevel = (v: number | undefined, d: number, lo: number): number =>
    Number.isInteger(v) ? Math.min(6, Math.max(lo, v!)) : d;
  const frameLevel = clampLevel(options.frameLevel, 2, 1);
  const sectionLevel = clampLevel(options.sectionLevel, 1, 0);
  const ctx: Ctx = {
    labels: options.labels ?? "color",
    labelSet: new Set((options.labelSet ?? []).map((n) => n.normalize("NFC"))),
    codeEnv: options.codeEnv ?? "verbatim",
    attachmentDir: options.attachmentDir ?? "attachments",
    strike: false,
    check: false,
    labelColor: false,
    plain: false,
    budget: 0,
  };
  const max = options.maxFrameLines ?? 0;
  const cont = options.contLabel ?? "(cont.)";
  const text = markdown.replace(/\r\n?/g, "\n");
  const body = splitNoteSource(text).body;
  const pieces = parse(body.split("\n"), ctx, true);
  const title = options.title ?? deriveTitle(body);

  const plainCtx: Ctx = { ...ctx, plain: true };
  const plainTitle = (s: string): string => inline(s, plainCtx);

  const chunks: string[] = [];
  let curTitle = "";
  let curUnits: Unit[] = [];
  let sectionTitle = "";
  let open = false;
  const flush = (): void => {
    if (!open) return;
    if (curUnits.length > 0 || curTitle !== "" || sectionTitle === "") {
      for (const f of pack(curTitle, curUnits, max, cont)) chunks.push(frameTex(f));
    }
    open = false;
    curUnits = [];
  };
  for (const p of pieces) {
    if (p.kind === "unit") {
      if (!open) {
        open = true;
        curTitle = sectionTitle;
      }
      curUnits.push(p.u);
      continue;
    }
    const { level, text: ht } = p.h;
    const t = plainTitle(ht);
    const isSection = sectionLevel > 0 && level < frameLevel && level <= sectionLevel;
    const isSub = sectionLevel > 0 && level < frameLevel && level > sectionLevel;
    if (isSection || isSub) {
      flush();
      chunks.push(`\\${isSection ? "section" : "subsection"}{${t}}`);
      sectionTitle = t;
      open = false;
    } else if (level <= frameLevel) {
      flush();
      open = true;
      curTitle = t;
    } else {
      if (!open) {
        open = true;
        curTitle = sectionTitle;
      }
      curUnits.push({ tex: `\\textbf{${inline(ht, ctx)}}`, weight: 1, fragile: false });
    }
  }
  flush();
  const frames = chunks.join("\n\n");
  if (options.standalone === false) return `${frames}\n`;

  const pre: string[] = [];
  const theme = options.theme && /^[A-Za-z]+$/.test(options.theme) ? options.theme : "";
  pre.push("\\documentclass[aspectratio=169]{beamer}");
  if (theme) pre.push(`\\usetheme{${theme}}`);
  if (HANGUL.test(frames) || HANGUL.test(title)) pre.push("\\usepackage{kotex}");
  pre.push("\\usepackage{graphicx}");
  if (ctx.strike) pre.push("\\usepackage[normalem]{ulem}");
  if (ctx.check) pre.push("\\usepackage{amssymb}");
  if (ctx.codeEnv === "lstlisting") pre.push("\\usepackage{listings}");
  if (ctx.labelColor) pre.push("\\definecolor{pplabel}{RGB}{90,90,160}");
  if (title !== "") pre.push(`\\title{${escapeLatex(title)}}`);
  if (options.author) pre.push(`\\author{${escapeLatex(options.author)}}`);
  pre.push("\\date{}");
  const doc = ["\\begin{document}"];
  if (title !== "") doc.push("\\begin{frame}\n\\titlepage\n\\end{frame}");
  if (frames !== "") doc.push(frames);
  doc.push("\\end{document}");
  return `${pre.join("\n")}\n\n${doc.join("\n\n")}\n`;
}
