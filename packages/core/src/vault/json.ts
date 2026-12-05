// A strict JSON (RFC 8259) reader that keeps source positions, so a file can be edited in place:
// only the bytes of a changed value are replaced, everything else (spacing, key order, unknown
// members, line endings) stays as written. Duplicate member names are reported as an error,
// because JSON readers disagree on which one wins.
// Pure TypeScript: no DOM, Node or Electron APIs. Positions are UTF-16 code unit offsets.

export type JsonNode =
  | JsonObjectNode
  | JsonArrayNode
  | {
      readonly type: "string";
      readonly value: string;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: "number";
      readonly value: number;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly type: "boolean";
      readonly value: boolean;
      readonly start: number;
      readonly end: number;
    }
  | { readonly type: "null"; readonly start: number; readonly end: number };

export interface JsonMember {
  readonly key: string;
  /** Offset of the opening quote of the key. */
  readonly keyStart: number;
  /** Offset just after the closing quote of the key. */
  readonly keyEnd: number;
  readonly value: JsonNode;
}

export interface JsonObjectNode {
  readonly type: "object";
  readonly members: readonly JsonMember[];
  readonly start: number;
  readonly end: number;
}

export interface JsonArrayNode {
  readonly type: "array";
  readonly items: readonly JsonNode[];
  readonly start: number;
  readonly end: number;
}

export class JsonSyntaxError extends Error {
  override readonly name = "JsonSyntaxError";
  constructor(
    message: string,
    readonly offset: number,
  ) {
    super(`${message} at offset ${offset}`);
  }
}

const MAX_DEPTH = 256;

/** JSON whitespace: space, tab, line feed, carriage return. Nothing else. */
const isWs = (c: number): boolean => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?/y;

/**
 * Parses `text` as one JSON value. A leading U+FEFF (byte order mark) is skipped; the root's
 * offsets still refer to `text`. Throws `JsonSyntaxError`.
 */
export function parseJsonWithSpans(text: string): JsonNode {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;

  const fail = (message: string, at = i): never => {
    throw new JsonSyntaxError(message, at);
  };
  const skipWs = (): void => {
    while (i < text.length && isWs(text.charCodeAt(i))) i++;
  };

  const parseString = (): string => {
    // text[i] is the opening quote.
    i++;
    let out = "";
    let runStart = i;
    for (;;) {
      if (i >= text.length) fail("unterminated string");
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        out += text.slice(runStart, i);
        i++;
        return out;
      }
      if (c < 0x20) fail("control character in string");
      if (c !== 0x5c) {
        i++;
        continue;
      }
      out += text.slice(runStart, i);
      const e = text[i + 1];
      switch (e) {
        case '"':
          out += '"';
          break;
        case "\\":
          out += "\\";
          break;
        case "/":
          out += "/";
          break;
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case "u": {
          const hex = text.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("bad \\u escape");
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
          break;
        }
        default:
          fail("bad escape");
      }
      i += 2;
      runStart = i;
    }
  };

  const parseValue = (depth: number): JsonNode => {
    if (depth > MAX_DEPTH) fail("nesting too deep");
    skipWs();
    const start = i;
    const c = text[i];
    if (c === "{") {
      i++;
      const members: JsonMember[] = [];
      const seen = new Set<string>();
      skipWs();
      if (text[i] === "}") {
        i++;
        return { type: "object", members, start, end: i };
      }
      for (;;) {
        skipWs();
        if (text[i] !== '"') fail("expected a member name");
        const keyStart = i;
        const key = parseString();
        const keyEnd = i;
        if (seen.has(key)) fail(`duplicate member name ${JSON.stringify(key)}`, keyStart);
        seen.add(key);
        skipWs();
        if (text[i] !== ":") fail("expected ':'");
        i++;
        const value = parseValue(depth + 1);
        members.push({ key, keyStart, keyEnd, value });
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "}") {
          i++;
          return { type: "object", members, start, end: i };
        }
        fail("expected ',' or '}'");
      }
    }
    if (c === "[") {
      i++;
      const items: JsonNode[] = [];
      skipWs();
      if (text[i] === "]") {
        i++;
        return { type: "array", items, start, end: i };
      }
      for (;;) {
        items.push(parseValue(depth + 1));
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") {
          i++;
          return { type: "array", items, start, end: i };
        }
        fail("expected ',' or ']'");
      }
    }
    if (c === '"') {
      const value = parseString();
      return { type: "string", value, start, end: i };
    }
    if (text.startsWith("true", i)) {
      i += 4;
      return { type: "boolean", value: true, start, end: i };
    }
    if (text.startsWith("false", i)) {
      i += 5;
      return { type: "boolean", value: false, start, end: i };
    }
    if (text.startsWith("null", i)) {
      i += 4;
      return { type: "null", start, end: i };
    }
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(text);
    if (m && m[0] !== "" && m[0] !== "-") {
      i += m[0].length;
      return { type: "number", value: Number(m[0]), start, end: i };
    }
    return fail(i >= text.length ? "unexpected end of text" : "unexpected character");
  };

  const root = parseValue(0);
  skipWs();
  if (i < text.length) fail("text after the JSON value");
  return root;
}
