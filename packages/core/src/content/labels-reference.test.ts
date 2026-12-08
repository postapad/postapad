// Label detection and label renaming use indexes and prefix counts to stay linear. They must
// give the same results as the direct (quadratic) reading of the rules, written out below.

import { describe, expect, it } from "vitest";
import { renameLabel } from "./edit";
import { buildRuns, tokenizeRun, type BracketPair, type StrikePair } from "./inline";
import { findLabelMatches, type LabelMatch } from "./labels";
import { scanBody } from "./scan";

const isSpace = (c: string | undefined): boolean => c === undefined || /\s/.test(c);
const isPunct = (c: string | undefined): boolean =>
  c !== undefined && /^(?:[!-/:-@[-`{-~]|\p{P})$/u.test(c);

/** Brackets and strikethrough pairs of a run; a code span closes at the next run of equal length. */
function referenceTokenize(s: string): { brackets: BracketPair[]; strikes: StrikePair[] } {
  const brackets: BracketPair[] = [];
  const strikes: StrikePair[] = [];
  const stack: { pos: number; image: boolean }[] = [];
  let pending: number | null = null;
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === "\\" && i + 1 < s.length) {
      i += 2;
    } else if (c === "`") {
      let n = 1;
      while (s[i + n] === "`") n++;
      let j = i + n;
      let end = -1;
      while (j < s.length) {
        if (s[j] === "`") {
          let m = 1;
          while (s[j + m] === "`") m++;
          if (m === n) {
            end = j + m;
            break;
          }
          j += m;
        } else j++;
      }
      i = end === -1 ? i + n : end;
    } else if (c === "[") {
      stack.push({ pos: i, image: s[i - 1] === "!" });
      i++;
    } else if (c === "]") {
      const o = stack.pop();
      if (o) brackets.push({ open: o.pos, close: i, image: o.image });
      i++;
    } else if (c === "~") {
      let n = 1;
      while (s[i + n] === "~") n++;
      if (n === 2) {
        // CommonMark: left-flanking opens, right-flanking closes.
        const before = Array.from(s.slice(Math.max(0, i - 2), i)).pop();
        const after = Array.from(s.slice(i + 2, i + 4))[0];
        const left = !isSpace(after) && (!isPunct(after) || isSpace(before) || isPunct(before));
        const right = !isSpace(before) && (!isPunct(before) || isSpace(after) || isPunct(after));
        if (pending !== null && right) {
          strikes.push({ open: pending, close: i });
          pending = null;
        } else if (left) pending = i;
      }
      i += n;
    } else i++;
  }
  return { brackets, strikes };
}

const refKey = (s: string): string => s.normalize("NFC").toLowerCase();

function referenceLabels(
  body: string,
  labelSet: readonly string[],
): Omit<LabelMatch, "resolvedAt" | "stamp" | "after">[] {
  if (labelSet.length === 0 || !body.includes("[")) return [];
  const byNfc = new Map<string, string>();
  for (const n of labelSet) if (n !== "") byNfc.set(n.normalize("NFC"), n);
  const lines = scanBody(body);
  const defs = new Set<string>();
  for (const l of lines) {
    if (l.kind !== "text") continue;
    const m = /^ {0,3}\[([^\]\\]+)\]:/.exec(l.text);
    if (m) defs.add(refKey(m[1]!));
  }
  const found: Omit<LabelMatch, "resolvedAt" | "stamp" | "after">[] = [];
  for (const run of buildRuns(lines)) {
    const s = run.text;
    const { brackets, strikes } = referenceTokenize(s);
    const isLink = (b: BracketPair): boolean => {
      const own = s.slice(b.open + 1, b.close);
      if (s[b.close + 1] === "(" || defs.has(refKey(own))) return true;
      if (s[b.close + 1] !== "[") return false;
      const ref = brackets.find((r) => r.open === b.close + 1);
      if (!ref) return false;
      const refText = s.slice(ref.open + 1, ref.close);
      return defs.has(refKey(refText === "" ? own : refText));
    };
    const links = brackets.filter(isLink);
    const wrapped = (b: BracketPair): boolean =>
      brackets.some((o) => o.open === b.open - 1 && o.close === b.close + 1);
    for (const b of brackets) {
      const inside = s.slice(b.open + 1, b.close);
      if (b.image || inside.includes("[") || wrapped(b)) continue;
      const name = byNfc.get(inside.normalize("NFC"));
      if (name === undefined) continue;
      if (links.some((l) => l.open <= b.open && l.close >= b.close)) continue;
      const resolved = strikes.some((p) => p.open + 2 <= b.open && p.close >= b.close + 1);
      const exact = strikes.find((p) => p.open + 2 === b.open && p.close === b.close + 1);
      found.push({
        name,
        resolved,
        from: run.offsets[b.open]!,
        to: run.offsets[b.close]! + 1,
        wrap: exact ? { from: run.offsets[exact.open]!, to: run.offsets[exact.close]! + 2 } : null,
      });
    }
  }
  return found.sort((a, b) => a.from - b.from);
}

function rng(seed: number): () => number {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 0x100000000;
  };
}

// prettier-ignore
const PIECES = [
  "[", "]", "[idea]", "idea", "[x]", "[a]", "a", "~~", "~", "~~~", "`", "``", "```", "\\", "(",
  ")", "!", "[a]: u\n", "[idea]: u\n", "[A]", "[Idea]", "\n", "\r\n", "\n\n", "> ", "- ", "# ",
  "    ", "한글", "[한글]", "[e\u0301]", "[é]", " ", "[]", "[[", "]]", "```\n", "- [ ] ", "](u)",
  "][", "][]", "[a][", "😀", "\\[", "|", "---\n",
];
const SET = ["idea", "x", "a", "한글", "é", "A"];

function sample(rand: () => number, pieces: readonly string[], max: number): string {
  const len = 1 + Math.floor(rand() * max);
  let s = "";
  for (let k = 0; k < len; k++) s += pieces[Math.floor(rand() * pieces.length)]!;
  return s;
}

describe("label detection matches the direct reading of the rules", () => {
  it("tokenizeRun", () => {
    const rand = rng(81);
    const pieces = ["`", "``", "```", "\\", "\\`", "[", "]", "!", "~~", "~", "a", " ", "\n"];
    for (let n = 0; n < 40_000; n++) {
      const s = sample(rand, pieces, 30);
      const { brackets, strikes } = tokenizeRun(s);
      expect({ brackets, strikes }, JSON.stringify(s)).toEqual(referenceTokenize(s));
    }
  });

  it("findLabelMatches", () => {
    const rand = rng(82);
    for (let n = 0; n < 40_000; n++) {
      const s = sample(rand, PIECES, 30);
      const got = findLabelMatches(s, SET).map(({ name, resolved, from, to, wrap }) => ({
        name,
        resolved,
        from,
        to,
        wrap,
      }));
      expect(got, JSON.stringify(s)).toEqual(referenceLabels(s, SET));
    }
  });

  it("renameLabel replaces each match from the end", () => {
    const rand = rng(83);
    const names = ["thought", "x", "a b", "한", "é"];
    let renamed = 0;
    for (let n = 0; n < 20_000; n++) {
      const s = sample(rand, PIECES, 30);
      const from = SET[Math.floor(rand() * SET.length)]!;
      const to = names[Math.floor(rand() * names.length)]!;
      const r = renameLabel(s, from, to);
      if (r.count === 0) continue;
      renamed++;
      let want = s;
      const matches = referenceLabels(s, [from]);
      for (let i = matches.length - 1; i >= 0; i--) {
        const m = matches[i]!;
        want = want.slice(0, m.from + 1) + to + want.slice(m.to - 1);
      }
      expect(r, JSON.stringify([s, from, to])).toEqual({ text: want, count: matches.length });
    }
    expect(renamed).toBeGreaterThan(2000);
  });
});
