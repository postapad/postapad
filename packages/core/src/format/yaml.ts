// Minimal YAML 1.2 (core schema) reader for frontmatter, plus the string quoting
// rules of FORMAT.md §3.4. Only what the note format needs:
// - a top-level block mapping with unique keys, split into per-key line extents (§3.4);
// - values: plain / single / double quoted scalars, literal and folded block scalars,
//   flow and block sequences and mappings (nested), comments;
// - anchors, tags and aliases are accepted but not interpreted ("opaque" values);
// - collections nest at most MAX_YAML_DEPTH deep.
// Anything outside this subset is reported as a parse error, which makes the
// frontmatter invalid (§3.2) and therefore read-only for metadata edits.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { isWhitespace } from "./lines";

export type YamlScalarStyle = "plain" | "single" | "double" | "literal" | "folded";

export type YamlNode =
  /** `text` is the decoded scalar text; for plain scalars it is resolved with `resolvePlain`. */
  | { readonly kind: "scalar"; readonly style: YamlScalarStyle; readonly text: string }
  | { readonly kind: "seq"; readonly items: readonly YamlNode[] }
  | { readonly kind: "map"; readonly keys: readonly string[] }
  /** A value with an anchor, tag or alias: valid YAML, but its type is not interpreted. */
  | { readonly kind: "opaque" };

/** A scalar resolved with the YAML 1.2 core schema. */
export type YamlScalarValue =
  | { readonly type: "null" }
  | { readonly type: "bool"; readonly value: boolean }
  | { readonly type: "int"; readonly value: number }
  | { readonly type: "float"; readonly value: number }
  | { readonly type: "str"; readonly value: string };

/** One top-level key of the frontmatter mapping with its line extent (§3.4). */
export interface YamlEntry {
  /** Decoded key. */
  readonly key: string;
  /** Key exactly as written (quotes included), without the `:`. */
  readonly keyRaw: string;
  /** Text after the `:` on the key line (value and comment, without line ending). */
  readonly rest: string;
  /** Index of the key line in the YAML lines. */
  readonly line: number;
  /** Number of lines of the extent: key line + its value lines (§3.4). */
  readonly lineCount: number;
  /**
   * Blank lines right after the extent that the value owns: YAML reads them as trailing line breaks of
   * a keep-chomping block scalar (`|+`, `>+`) that ends the value, at any depth. They stay outside the
   * extent (§3.4), so an edit that moved them would change the value.
   */
  readonly trailingBlank: number;
  readonly value: YamlNode;
}

export type YamlDocument =
  | { readonly ok: true; readonly entries: readonly YamlEntry[] }
  | { readonly ok: false; readonly error: string };

class YamlError extends Error {}

function fail(message: string): never {
  throw new YamlError(message);
}

/**
 * Deepest nesting of collections inside a top-level value (§3.2). Deeper YAML is outside the
 * subset: invalid frontmatter. Also bounds the recursion of this reader on untrusted text.
 */
export const MAX_YAML_DEPTH = 64;

/**
 * Whether the value parsed last ends in a keep-chomping block scalar. Every `parseValue` resets it
 * and `parseBlockScalar` sets it, so after parsing a value it describes that value's last node.
 */
let endsInKeep = false;

/** Nesting level of a collection inside `depth` enclosing ones; fails past the limit. */
function nested(depth: number): number {
  if (depth >= MAX_YAML_DEPTH) fail("nesting too deep");
  return depth + 1;
}

// ---------------------------------------------------------------------------
// Scalar resolution (YAML 1.2 core schema) and YAML 1.1 look-alikes

const CORE_NULL = /^(?:~|null|Null|NULL)?$/;
const CORE_BOOL = /^(?:true|True|TRUE|false|False|FALSE)$/;
const CORE_INT_DEC = /^[-+]?[0-9]+$/;
const CORE_INT_OCT = /^0o[0-7]+$/;
const CORE_INT_HEX = /^0x[0-9a-fA-F]+$/;
const CORE_FLOAT = /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/;
const CORE_INF = /^[-+]?\.(?:inf|Inf|INF)$/;
const CORE_NAN = /^\.(?:nan|NaN|NAN)$/;

/** Resolves a plain scalar with the YAML 1.2 core schema (§3.2). */
export function resolvePlain(text: string): YamlScalarValue {
  if (CORE_NULL.test(text)) return { type: "null" };
  if (CORE_BOOL.test(text)) return { type: "bool", value: text[0] === "t" || text[0] === "T" };
  if (CORE_INT_DEC.test(text)) return { type: "int", value: Number.parseInt(text, 10) };
  if (CORE_INT_OCT.test(text)) return { type: "int", value: Number.parseInt(text.slice(2), 8) };
  if (CORE_INT_HEX.test(text)) return { type: "int", value: Number.parseInt(text.slice(2), 16) };
  if (CORE_FLOAT.test(text)) return { type: "float", value: Number.parseFloat(text) };
  if (CORE_INF.test(text)) {
    return { type: "float", value: text[0] === "-" ? -Infinity : Infinity };
  }
  if (CORE_NAN.test(text)) return { type: "float", value: Number.NaN };
  return { type: "str", value: text };
}

/** Resolves a scalar node; quoted and block scalars are always strings. */
export function resolveScalar(node: YamlNode): YamlScalarValue | null {
  if (node.kind !== "scalar") return null;
  return node.style === "plain" ? resolvePlain(node.text) : { type: "str", value: node.text };
}

const Y11_BOOL =
  /^(?:y|Y|yes|Yes|YES|n|N|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF)$/;
const Y11_NULL = /^(?:~|null|Null|NULL)$/;
const Y11_INT =
  /^[-+]?(?:0b[01_]+|0[0-7_]+|0|[1-9][0-9_]*|0x[0-9a-fA-F_]+|[1-9][0-9_]*(?::[0-5]?[0-9])+)$/;
const Y11_FLOAT =
  /^(?:[-+]?(?:[0-9][0-9_]*)?\.[0-9.]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
const Y11_TIMESTAMP =
  /^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:(?:[Tt]|[ \t]+)[0-9]{1,2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9]{1,2}(?::[0-9]{2})?))?)?$/;
const Y11_SPECIAL = /^(?:<<|=)$/;

/** True when a plain scalar would read as something other than a string in YAML 1.1. */
function isYaml11NonString(text: string): boolean {
  return (
    Y11_BOOL.test(text) ||
    Y11_NULL.test(text) ||
    Y11_INT.test(text) ||
    Y11_FLOAT.test(text) ||
    Y11_TIMESTAMP.test(text) ||
    Y11_SPECIAL.test(text)
  );
}

// ---------------------------------------------------------------------------
// String writing (§3.4)

const INDICATOR_START = /^[-?:,[\]{}#&*!|>'"%@`]/;
const FLOW_INDICATORS = /[,[\]{}]/;
// Characters that are written as escapes (§3.4): control characters (Cc), U+2028,
// U+2029, U+FEFF, U+FFFE and U+FFFF. A string that contains one is always quoted.
// eslint-disable-next-line no-control-regex -- control characters must be quoted on purpose
const ESCAPED_CHARS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029\uFEFF\uFFFE\uFFFF]/;
// The escapes that JSON.stringify does not write itself (it escapes C0, `"` and `\`).
const EXTRA_ESCAPES = /[\u007F-\u009F\u2028\u2029\uFEFF\uFFFE\uFFFF]/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** `value` with every unpaired surrogate replaced by U+FFFD (§3.4). */
function wellFormed(value: string): string {
  return value.replace(LONE_SURROGATE, "\uFFFD");
}

/**
 * Whether `value` must be double-quoted (§3.4). `flow` adds the extra rule for
 * items of a flow sequence (topics).
 */
export function needsQuoting(value: string, flow = false): boolean {
  if (value === "") return true;
  if (isWhitespace(value[0]) || isWhitespace(value[value.length - 1])) return true;
  if (ESCAPED_CHARS.test(value)) return true;
  if (INDICATOR_START.test(value)) return true;
  if (value.includes(": ") || value.includes(" #") || value.endsWith(":")) return true;
  if (resolvePlain(value).type !== "str" || isYaml11NonString(value)) return true;
  if (flow && FLOW_INDICATORS.test(value)) return true;
  return false;
}

/**
 * Double-quoted YAML string (§3.4): JSON string escaping plus lower-case `\u`
 * escapes for DEL, C1 controls, U+2028, U+2029, U+FEFF, U+FFFE and U+FFFF.
 * Unpaired surrogates are written as U+FFFD.
 */
export function quoteYamlString(value: string): string {
  return JSON.stringify(wellFormed(value)).replace(
    EXTRA_ESCAPES,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * Writes a string as a plain scalar when unambiguous, else double-quoted (§3.4).
 * Unpaired surrogates are written as U+FFFD.
 */
export function formatYamlString(value: string, flow = false): string {
  const v = wellFormed(value);
  return needsQuoting(v, flow) ? quoteYamlString(v) : v;
}

// ---------------------------------------------------------------------------
// Lines

type LineKind = "blank" | "comment" | "content";

interface Classified {
  readonly kind: LineKind;
  /** Number of leading spaces. */
  readonly indent: number;
  /** Text after the indentation (content lines). */
  readonly content: string;
}

function classify(raw: string): Classified {
  let indent = 0;
  while (raw.charCodeAt(indent) === 0x20) indent++;
  const rest = raw.slice(indent);
  const trimmed = rest.replace(/^[ \t]+/, "");
  if (trimmed === "") return { kind: "blank", indent, content: "" };
  if (trimmed[0] === "#") return { kind: "comment", indent, content: trimmed };
  if (rest[0] === "\t") fail("tab used for indentation");
  return { kind: "content", indent, content: rest };
}

function isSeqItem(content: string): boolean {
  return content === "-" || content.startsWith("- ") || content.startsWith("-\t");
}

function isWs(c: string | undefined): boolean {
  return c === " " || c === "\t";
}

/**
 * `s` without trailing spaces and tabs (and line feeds when `lf`). A loop, not a
 * `/[ \t]+$/` regex: that takes quadratic time on a long run of spaces.
 */
function trimEndSpaces(s: string, lf = false): string {
  let end = s.length;
  for (;;) {
    const c = s[end - 1];
    if (isWs(c) || (lf && c === "\n")) end--;
    else break;
  }
  return end === s.length ? s : s.slice(0, end);
}

// ---------------------------------------------------------------------------
// Quoted scalars

/** A `\uXXXX` or `\UXXXXXXXX` escape at `i` that is a low surrogate: its value and end. */
function lowSurrogateEscape(s: string, i: number): { value: number; end: number } | null {
  if (s[i] !== "\\") return null;
  const len = s[i + 1] === "u" ? 4 : s[i + 1] === "U" ? 8 : 0;
  if (len === 0) return null;
  const hex = s.slice(i + 2, i + 2 + len);
  if (!new RegExp(`^[0-9a-fA-F]{${len}}$`).test(hex)) return null;
  const value = Number.parseInt(hex, 16);
  return value >= 0xdc00 && value < 0xe000 ? { value, end: i + 2 + len } : null;
}

/** Reads a double-quoted scalar starting at `pos` (the opening quote). */
function readDoubleQuoted(s: string, pos: number): { text: string; end: number } {
  let out = "";
  let i = pos + 1;
  while (i < s.length) {
    const c = s[i] as string;
    if (c === '"') return { text: out, end: i + 1 };
    if (c === "\\") {
      const e = s[i + 1];
      if (e === "\n") {
        i += 2;
        while (isWs(s[i])) i++;
        continue;
      }
      const simple: Record<string, string> = {
        "0": "\0",
        a: "\x07",
        b: "\b",
        t: "\t",
        "\t": "\t",
        n: "\n",
        v: "\v",
        f: "\f",
        r: "\r",
        e: "\x1b",
        " ": " ",
        '"': '"',
        "/": "/",
        "\\": "\\",
        N: "\u0085",
        _: " ",
        L: "\u2028",
        P: "\u2029",
      };
      if (e !== undefined && e in simple) {
        out += simple[e];
        i += 2;
        continue;
      }
      const len = e === "x" ? 2 : e === "u" ? 4 : e === "U" ? 8 : 0;
      if (len === 0) fail("unknown escape in double-quoted scalar");
      const hex = s.slice(i + 2, i + 2 + len);
      if (!new RegExp(`^[0-9a-fA-F]{${len}}$`).test(hex))
        fail("bad escape in double-quoted scalar");
      const cp = Number.parseInt(hex, 16);
      if (cp > 0x10ffff) fail("bad code point in double-quoted scalar");
      i += 2 + len;
      if (cp >= 0xd800 && cp < 0xe000) {
        // A high surrogate escape directly followed by a low one is one character (as JSON
        // writes it); any other surrogate escape is U+FFFD, as in the Rust twin (§3.4).
        const low = cp < 0xdc00 ? lowSurrogateEscape(s, i) : null;
        if (low === null) {
          out += "�";
          continue;
        }
        out += String.fromCodePoint(0x10000 + ((cp - 0xd800) << 10) + (low.value - 0xdc00));
        i = low.end;
        continue;
      }
      out += String.fromCodePoint(cp);
      continue;
    }
    if (c === "\n") {
      i = foldLineBreak(s, i, (o) => (out = o), out);
      continue;
    }
    out += c;
    i++;
  }
  return fail("unclosed double-quoted scalar");
}

/** Reads a single-quoted scalar starting at `pos` (the opening quote). */
function readSingleQuoted(s: string, pos: number): { text: string; end: number } {
  let out = "";
  let i = pos + 1;
  while (i < s.length) {
    const c = s[i] as string;
    if (c === "'") {
      if (s[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      return { text: out, end: i + 1 };
    }
    if (c === "\n") {
      i = foldLineBreak(s, i, (o) => (out = o), out);
      continue;
    }
    out += c;
    i++;
  }
  return fail("unclosed single-quoted scalar");
}

/** Line folding inside a flow scalar: one break → space, n empty lines → n breaks. */
function foldLineBreak(s: string, i: number, set: (out: string) => void, out: string): number {
  out = trimEndSpaces(out);
  i++;
  while (isWs(s[i])) i++;
  let empties = 0;
  while (s[i] === "\n") {
    empties++;
    i++;
    while (isWs(s[i])) i++;
  }
  set(out + (empties > 0 ? "\n".repeat(empties) : " "));
  return i;
}

/** After a flow value: only whitespace and comments may follow. */
function checkTrailing(s: string, end: number): void {
  const parts = s.slice(end).split("\n");
  const first = parts[0] as string;
  if (!/^[ \t]*$/.test(first) && !/^[ \t]+#/.test(first)) fail("text after value");
  for (const p of parts.slice(1)) {
    if (!/^[ \t]*(?:#.*)?$/.test(p)) fail("text after value");
  }
}

// ---------------------------------------------------------------------------
// Flow collections

class FlowReader {
  i: number;
  /** Collections enclosing the current position. */
  depth: number;
  constructor(
    readonly s: string,
    start: number,
    depth: number,
  ) {
    this.i = start;
    this.depth = depth;
  }

  skip(): void {
    const s = this.s;
    for (;;) {
      const c = s[this.i];
      if (c === " " || c === "\t" || c === "\n") {
        this.i++;
      } else if (c === "#" && (this.i === 0 || /[ \t\n]/.test(s[this.i - 1] as string))) {
        while (this.i < s.length && s[this.i] !== "\n") this.i++;
      } else {
        return;
      }
    }
  }

  node(): YamlNode {
    this.skip();
    const s = this.s;
    const c = s[this.i];
    if (c === "[") return this.seq();
    if (c === "{") return this.map();
    if (c === '"') {
      const r = readDoubleQuoted(s, this.i);
      this.i = r.end;
      return { kind: "scalar", style: "double", text: r.text };
    }
    if (c === "'") {
      const r = readSingleQuoted(s, this.i);
      this.i = r.end;
      return { kind: "scalar", style: "single", text: r.text };
    }
    if (c === "&" || c === "!" || c === "*") {
      // Properties (anchor, tag) before a node, or an alias. Read in a loop: a run of
      // properties must not recurse once per property.
      for (;;) {
        const k = s[this.i];
        while (this.i < s.length && !/[ \t\n,[\]{}]/.test(s[this.i] as string)) this.i++;
        if (k === "*") return { kind: "opaque" };
        this.skip();
        const n = s[this.i];
        if (n === "," || n === "]" || n === "}" || n === undefined) return { kind: "opaque" };
        if (n !== "&" && n !== "!" && n !== "*") {
          this.node();
          return { kind: "opaque" };
        }
      }
    }
    return this.plain();
  }

  plain(): YamlNode {
    const s = this.s;
    const c = s[this.i];
    if (c === undefined || /[,[\]{}#|>'"%@`]/.test(c)) fail("unexpected character in flow");
    if ((c === "-" || c === "?" || c === ":") && /[ \t\n,[\]{}]/.test(s[this.i + 1] ?? " ")) {
      fail("unexpected indicator in flow");
    }
    let out = "";
    for (;;) {
      const ch = s[this.i];
      if (ch === undefined || ch === "," || ch === "[" || ch === "]" || ch === "{" || ch === "}") {
        break;
      }
      if (ch === ":" && /[ \t\n,[\]{}]/.test(s[this.i + 1] ?? " ")) break;
      if (ch === "#" && /[ \t\n]/.test(s[this.i - 1] ?? " ")) break;
      if (ch === "\n") {
        out = trimEndSpaces(out);
        this.i++;
        let empties = 0;
        for (;;) {
          while (isWs(s[this.i])) this.i++;
          if (s[this.i] !== "\n") break;
          empties++;
          this.i++;
        }
        if (s[this.i] === "#") break;
        out += empties > 0 ? "\n".repeat(empties) : " ";
        continue;
      }
      out += ch;
      this.i++;
    }
    return { kind: "scalar", style: "plain", text: trimEndSpaces(out, true) };
  }

  seq(): YamlNode {
    const outer = this.depth;
    this.depth = nested(outer);
    const node = this.seqItems();
    this.depth = outer;
    return node;
  }

  seqItems(): YamlNode {
    this.i++;
    const items: YamlNode[] = [];
    for (;;) {
      this.skip();
      if (this.s[this.i] === "]") {
        this.i++;
        return { kind: "seq", items };
      }
      let item = this.node();
      this.skip();
      if (this.s[this.i] === ":") {
        // Single-pair mapping inside a sequence: `[a: b]`.
        this.i++;
        this.skip();
        const n = this.s[this.i];
        if (n !== "," && n !== "]") this.node();
        item = { kind: "map", keys: [] };
        this.skip();
      }
      items.push(item);
      const c = this.s[this.i];
      if (c === ",") {
        this.i++;
        continue;
      }
      if (c === "]") {
        this.i++;
        return { kind: "seq", items };
      }
      fail("expected , or ] in flow sequence");
    }
  }

  map(): YamlNode {
    const outer = this.depth;
    this.depth = nested(outer);
    const node = this.mapItems();
    this.depth = outer;
    return node;
  }

  mapItems(): YamlNode {
    this.i++;
    const keys: string[] = [];
    const seen = new Set<string>();
    for (;;) {
      this.skip();
      if (this.s[this.i] === "}") {
        this.i++;
        return { kind: "map", keys };
      }
      const key = this.node();
      const keyText = key.kind === "scalar" ? key.text : `\u0000${keys.length}`;
      if (seen.has(keyText)) fail("duplicate key");
      seen.add(keyText);
      keys.push(keyText);
      this.skip();
      if (this.s[this.i] === ":") {
        this.i++;
        this.skip();
        const n = this.s[this.i];
        if (n !== "," && n !== "}") this.node();
        this.skip();
      }
      const c = this.s[this.i];
      if (c === ",") {
        this.i++;
        continue;
      }
      if (c === "}") {
        this.i++;
        return { kind: "map", keys };
      }
      fail("expected , or } in flow mapping");
    }
  }
}

// ---------------------------------------------------------------------------
// Block structure

interface KeyLine {
  readonly key: string;
  readonly keyRaw: string;
  /** Text after the `:`. */
  readonly rest: string;
}

/** Parses `key: ...` at the start of `content` (no indentation), or returns null. */
function parseKeyLine(content: string): KeyLine | null {
  const c0 = content[0];
  if (c0 === undefined) return null;
  let key: string;
  let keyRaw: string;
  let i: number;
  if (c0 === '"' || c0 === "'") {
    let r: { text: string; end: number };
    try {
      r = c0 === '"' ? readDoubleQuoted(content, 0) : readSingleQuoted(content, 0);
    } catch {
      return null;
    }
    key = r.text;
    keyRaw = content.slice(0, r.end);
    i = r.end;
    while (isWs(content[i])) i++;
    if (content[i] !== ":") return null;
  } else {
    if (/[,[\]{}#&*!|>%@`]/.test(c0)) return null;
    if ((c0 === "-" || c0 === "?" || c0 === ":") && (content.length === 1 || isWs(content[1]))) {
      return null;
    }
    i = -1;
    for (let j = 0; j < content.length; j++) {
      const ch = content[j];
      if (ch === "#" && j > 0 && isWs(content[j - 1])) return null;
      if (ch === ":" && (j + 1 === content.length || isWs(content[j + 1]))) {
        i = j;
        break;
      }
    }
    if (i <= 0) return null;
    keyRaw = trimEndSpaces(content.slice(0, i));
    key = keyRaw;
  }
  const after = content[i + 1];
  if (after !== undefined && !isWs(after)) return null;
  return { key, keyRaw, rest: content.slice(i + 1) };
}

/** Throws unless every non-blank line of `lines` is indented more than `parentIndent`. */
function requireDeeper(lines: readonly string[], parentIndent: number): void {
  for (const raw of lines) {
    if (/^[ \t]*$/.test(raw)) continue;
    let n = 0;
    while (raw.charCodeAt(n) === 0x20) n++;
    if (n <= parentIndent) fail("line not indented enough");
  }
}

/**
 * Parses the value of a mapping entry or sequence item: `inline` is the text after
 * `key:` / `-` on the same line, `cont` the raw lines that belong to the value.
 * `depth` is the number of collections enclosing the value (the top-level mapping not
 * counted).
 */
function parseValue(
  inline: string,
  cont: readonly string[],
  parentIndent: number,
  depth: number,
): YamlNode {
  endsInKeep = false;
  const s = inline.replace(/^[ \t]+/, "");
  if (s === "" || s[0] === "#") {
    if (s !== "" && inline === s) fail("comment without preceding space");
    return parseBlockNode(cont, parentIndent, depth);
  }
  const c = s[0] as string;
  if (c === "|" || c === ">") return parseBlockScalar(s, cont, parentIndent);
  if (c === "&" || c === "!" || c === "*") {
    // Anchors, tags and aliases are valid YAML but not interpreted here.
    return { kind: "opaque" };
  }
  if (c === '"' || c === "'" || c === "[" || c === "{") {
    const joined = [s, ...cont].join("\n");
    // Lines the value spans must be indented; lines after it may only be comments.
    const spanned = (end: number): void => {
      let start = s.length + 1;
      let n = 0;
      while (n < cont.length && start < end) start += (cont[n++] as string).length + 1;
      requireDeeper(cont.slice(0, n), parentIndent);
    };
    if (c === '"' || c === "'") {
      const r = c === '"' ? readDoubleQuoted(joined, 0) : readSingleQuoted(joined, 0);
      spanned(r.end);
      checkTrailing(joined, r.end);
      return { kind: "scalar", style: c === '"' ? "double" : "single", text: r.text };
    }
    const reader = new FlowReader(joined, 0, depth);
    const node = reader.node();
    spanned(reader.i);
    checkTrailing(joined, reader.i);
    return node;
  }
  return parsePlain(s, cont, parentIndent);
}

function parsePlain(first: string, cont: readonly string[], parentIndent: number): YamlNode {
  const c = first[0] as string;
  if (/[,[\]{}#|>'"%@`]/.test(c)) fail("plain scalar starts with an indicator");
  if ((c === "-" || c === "?" || c === ":") && (first.length === 1 || isWs(first[1]))) {
    fail("unexpected indicator");
  }
  const parts: string[] = [];
  let ended = false;
  const take = (line: string): void => {
    const m = /[ \t]#/.exec(line);
    const text = trimEndSpaces(m ? line.slice(0, m.index) : line);
    if (/:[ \t]/.test(text) || text.endsWith(":")) fail("mapping inside a plain scalar");
    parts.push(text);
    if (m) ended = true;
  };
  take(first);
  let empties = 0;
  let out = parts[0] as string;
  for (const raw of cont) {
    if (/^[ \t]*$/.test(raw)) {
      empties++;
      continue;
    }
    let n = 0;
    while (raw.charCodeAt(n) === 0x20) n++;
    const t = raw.replace(/^[ \t]+/, "");
    if (t[0] === "#") {
      ended = true;
      empties = 0;
      continue;
    }
    if (n <= parentIndent || ended) fail("unexpected text after plain scalar");
    parts.length = 0;
    take(t);
    out += (empties > 0 ? "\n".repeat(empties) : " ") + (parts[0] as string);
    empties = 0;
  }
  return { kind: "scalar", style: "plain", text: out };
}

function parseBlockScalar(header: string, cont: readonly string[], parentIndent: number): YamlNode {
  const m = /^([|>])([1-9])?([+-])?([1-9])?(?:[ \t]+#.*)?[ \t]*$/.exec(header);
  if (!m || (m[2] && m[4])) fail("bad block scalar header");
  const folded = m[1] === ">";
  const chomp = m[3] ?? "";
  const explicit = m[2] ?? m[4];
  let indent = explicit ? parentIndent + Number(explicit) : -1;
  if (indent < 0) {
    for (const raw of cont) {
      if (/^ *$/.test(raw)) continue;
      let n = 0;
      while (raw.charCodeAt(n) === 0x20) n++;
      indent = n;
      break;
    }
    if (indent >= 0 && indent <= parentIndent) fail("block scalar not indented");
  }
  let result = "";
  let empties = 0;
  let didRead = false;
  let moreIndented = false;
  for (const raw of cont) {
    let line: string;
    if (indent >= 0 && raw.length >= indent && /^ *$/.test(raw.slice(0, indent))) {
      line = raw.slice(indent);
    } else if (/^ *$/.test(raw)) {
      line = "";
    } else {
      return fail("block scalar line not indented enough");
    }
    if (line === "") {
      empties++;
      continue;
    }
    if (folded) {
      if (isWs(line[0])) {
        moreIndented = true;
        result += "\n".repeat(didRead ? 1 + empties : empties);
      } else if (moreIndented) {
        moreIndented = false;
        result += "\n".repeat(empties + 1);
      } else if (empties === 0) {
        if (didRead) result += " ";
      } else {
        result += "\n".repeat(empties);
      }
    } else {
      result += "\n".repeat(didRead ? 1 + empties : empties);
    }
    result += line;
    didRead = true;
    empties = 0;
  }
  if (chomp === "+") result += "\n".repeat(didRead ? 1 + empties : empties);
  else if (chomp === "" && didRead) result += "\n";
  endsInKeep = chomp === "+";
  return { kind: "scalar", style: folded ? "folded" : "literal", text: result };
}

/** A value written on the lines after `key:` / `-`. */
function parseBlockNode(cont: readonly string[], parentIndent: number, depth: number): YamlNode {
  const cls = cont.map(classify);
  const idx = cls.findIndex((l) => l.kind === "content");
  if (idx < 0) return { kind: "scalar", style: "plain", text: "" };
  const first = cls[idx] as Classified;
  if (first.indent < parentIndent) fail("line not indented enough");
  if (isSeqItem(first.content)) {
    return parseBlockSeq(cont.slice(idx), first.indent, nested(depth));
  }
  if (first.indent === parentIndent) fail("line not indented enough");
  if (parseKeyLine(first.content)) {
    return parseBlockMap(cont.slice(idx), first.indent, nested(depth));
  }
  return parseValue(first.content, cont.slice(idx + 1), parentIndent, depth);
}

/** A block sequence at nesting level `level`. */
function parseBlockSeq(lines: readonly string[], indent: number, level: number): YamlNode {
  const items: { inline: string; lines: string[] }[] = [];
  for (const raw of lines) {
    const cl = classify(raw);
    if (cl.kind === "content" && cl.indent <= indent) {
      if (cl.indent < indent || !isSeqItem(cl.content)) fail("bad block sequence");
      items.push({ inline: raw.slice(indent + 1), lines: [] });
    } else {
      items[items.length - 1]?.lines.push(raw);
    }
  }
  return {
    kind: "seq",
    items: items.map((it) => parseItem(it.inline, it.lines, indent, level)),
  };
}

/** An item of a block sequence; `depth` counts the collections enclosing it. */
function parseItem(
  inline: string,
  lines: readonly string[],
  indent: number,
  depth: number,
): YamlNode {
  const s = inline.replace(/^[ \t]+/, "");
  if (s === "" || s[0] === "#") return parseValue(inline, lines, indent, depth);
  // Column of the item content (a tab after `-` counts as one column).
  const col = indent + 1 + (inline.length - s.length);
  const synthetic = [" ".repeat(col) + s, ...lines];
  if (isSeqItem(s)) return parseBlockSeq(synthetic, col, nested(depth));
  if (parseKeyLine(s)) return parseBlockMap(synthetic, col, nested(depth));
  return parseValue(s, lines, indent, depth);
}

/** A block mapping at nesting level `level`. */
function parseBlockMap(lines: readonly string[], indent: number, level: number): YamlNode {
  const entries: { kl: KeyLine; lines: string[] }[] = [];
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const raw of lines) {
    const cl = classify(raw);
    const cur = entries[entries.length - 1];
    if (cl.kind === "content" && cl.indent <= indent) {
      if (cl.indent < indent) fail("bad indentation in mapping");
      if (cur && isSeqItem(cl.content)) {
        cur.lines.push(raw);
        continue;
      }
      const kl = parseKeyLine(cl.content);
      if (!kl) fail("expected a mapping key");
      if (seen.has(kl.key)) fail("duplicate key");
      seen.add(kl.key);
      keys.push(kl.key);
      entries.push({ kl, lines: [] });
    } else {
      cur?.lines.push(raw);
    }
  }
  for (const e of entries) parseValue(e.kl.rest, e.lines, indent, level);
  return { kind: "map", keys };
}

// ---------------------------------------------------------------------------
// Document

/**
 * Parses frontmatter YAML text given as lines (without line endings).
 * Valid iff it is empty / only comments, or a block mapping with unique keys (§3.2).
 * Extents follow §3.4: a key line plus the following lines that are indented, blank
 * or a block list item (`- x` in column 1), up to the last such non-blank line. A comment line in column 1
 * that is followed by more such lines of the same key is part of the key; trailing
 * blank and column-1 comment lines belong to no key.
 */
export function parseYamlDocument(lines: readonly string[]): YamlDocument {
  try {
    const entries: YamlEntry[] = [];
    const seen = new Set<string>();
    let i = 0;
    while (i < lines.length) {
      const t = lines[i] as string;
      const cl = classify(t);
      if (cl.kind !== "content") {
        i++;
        continue;
      }
      if (cl.indent > 0) fail("indented top-level content is not supported");
      if (isSeqItem(t)) fail("document is a sequence, not a mapping");
      const kl = parseKeyLine(t);
      if (!kl) fail("document is not a mapping");
      if (seen.has(kl.key)) fail("duplicate key");
      seen.add(kl.key);
      let last = i;
      for (let j = i + 1; j < lines.length; j++) {
        const u = lines[j] as string;
        if (/^[ \t]*$/.test(u) || u[0] === "#") continue;
        // "Starts with `-`" is read as a block list item (`-` + space/tab/end), as the
        // rule's own example says; `-key: x` is a new top-level key, not a list item.
        if (u[0] === " " || u[0] === "\t" || isSeqItem(u)) {
          last = j;
          continue;
        }
        break;
      }
      let value = parseValue(kl.rest, lines.slice(i + 1, last + 1), 0, 0);
      let keep = endsInKeep;
      // Trailing comment-only lines belong to no key when the value reads the same
      // without them (they are content in a block scalar, so those keep them). This
      // keeps comments when a key is removed or a key is inserted above them.
      let end = last;
      while (end > i && /^[ \t]*(?:#.*)?$/.test(lines[end] as string)) end--;
      if (end < last) {
        try {
          const trimmed = parseValue(kl.rest, lines.slice(i + 1, end + 1), 0, 0);
          if (JSON.stringify(trimmed) === JSON.stringify(value)) {
            last = end;
            keep = endsInKeep;
          }
        } catch (e) {
          if (!(e instanceof YamlError)) throw e;
        }
      }
      // A keep-chomping block scalar (`|+`, `>+`) that ends the value, at any depth, also owns the
      // blank lines after its extent: YAML reads them as trailing line breaks of the scalar. They
      // stay outside the extent (§3.4), but the value includes them (a scalar or sequence item
      // shows them in its text, a mapping in `trailingBlank`), so an edit that would move them
      // (a key inserted right after this one) is caught by the edit safety net.
      let trailingBlank = 0;
      if (keep) {
        let k = last + 1;
        while (k < lines.length && /^[ \t]*$/.test(lines[k] as string)) k++;
        if (k > last + 1) {
          try {
            value = parseValue(kl.rest, lines.slice(i + 1, k), 0, 0);
            trailingBlank = k - last - 1;
          } catch (e) {
            if (!(e instanceof YamlError)) throw e;
          }
        }
      }
      entries.push({
        key: kl.key,
        keyRaw: kl.keyRaw,
        rest: kl.rest,
        line: i,
        lineCount: last - i + 1,
        trailingBlank,
        value,
      });
      i = last + 1;
    }
    return { ok: true, entries };
  } catch (e) {
    if (e instanceof YamlError) return { ok: false, error: e.message };
    throw e;
  }
}

/**
 * Start index in `rest` (the text after `key:`) of a trailing `# comment` including
 * the whitespace before it, or -1 (§3.4). A quoted scalar ends at its closing quote
 * (`''` and backslash escapes do not close it); inside a flow collection a quote
 * starts a scalar only at the start of an item, key or value; in a plain scalar
 * quotes are ordinary characters.
 */
export function trailingCommentStart(rest: string): number {
  let i = 0;
  while (isWs(rest[i])) i++;
  const first = rest[i];
  const flow = first === "[" || first === "{";
  let quote: '"' | "'" | null = null;
  // Last character before `i` that is not whitespace (outside quotes).
  let prev = "";
  for (; i < rest.length; i++) {
    const c = rest[i] as string;
    if (quote === '"') {
      if (c === "\\") i++;
      else if (c === '"') {
        quote = null;
        prev = c;
      }
      continue;
    }
    if (quote === "'") {
      if (c === "'" && rest[i + 1] === "'") i++;
      else if (c === "'") {
        quote = null;
        prev = c;
      }
      continue;
    }
    if (c === "#" && i > 0 && isWs(rest[i - 1])) {
      let s = i;
      while (s > 0 && isWs(rest[s - 1])) s--;
      return s;
    }
    if (c === "#" && i === 0) return 0;
    if ((c === '"' || c === "'") && (prev === "" || (flow && "[{,:".includes(prev)))) {
      quote = c;
    }
    if (!isWs(c)) prev = c;
  }
  return -1;
}
