// Label detection (FORMAT.md §6.2). A label is `[name]` where `name` is in the
// vault's defined label set; resolved = inside GFM strikethrough.
// Pure TypeScript: no DOM, Node or Electron APIs.

import type { KnownMetadata, LabelOccurrence } from "../format/types";
import { labelNameProblem } from "../vault/labels-file";
import { buildRuns, tokenizeRun, type StrikePair } from "./inline";
import { scanBody, type ScannedLine } from "./scan";
import { stampFrom, type StampSpan } from "./stamps";

/** The labels defined for the vault (names without brackets). */
export type LabelSet = readonly string[];

/**
 * The note-local labels of a note (FORMAT.md §3.3 `labels`, §6.2): the entries of its `labels` key that define
 * a label, NFC, the first of equal names, in file order. An entry defines no label when it is empty, has
 * whitespace at either end or holds `[`, `]`, CR or LF (the name rules of §5.4); such entries stay in the file.
 */
export function noteLocalLabels(known: KnownMetadata): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of known.labels ?? []) {
    const nfc = raw.normalize("NFC");
    if (labelNameProblem(nfc) !== null || seen.has(nfc)) continue;
    seen.add(nfc);
    out.push(nfc);
  }
  return out;
}

/**
 * The label set of one note (FORMAT.md §6.2): the vault's `labelSet` plus the note's local labels whose names
 * are not already in it (a local name equal to a vault label is that vault label).
 */
export function noteLabelSet(known: KnownMetadata, labelSet: LabelSet): string[] {
  const local = noteLocalLabels(known);
  if (local.length === 0) return [...labelSet];
  const vault = new Set(labelSet.map((n) => n.normalize("NFC")));
  return [...labelSet, ...local.filter((n) => !vault.has(n))];
}

/** `labels` (the key's value as written) with `name` appended unless an equal (NFC) entry is there. */
export function withLocalLabel(labels: readonly string[] | undefined, name: string): string[] {
  const list = [...(labels ?? [])];
  const nfc = name.normalize("NFC");
  return list.some((l) => l.normalize("NFC") === nfc) ? list : [...list, nfc];
}

/** `labels` without the entries equal (NFC) to `name`; an empty result removes the key (§3.3). */
export function withoutLocalLabel(labels: readonly string[] | undefined, name: string): string[] {
  const nfc = name.normalize("NFC");
  return (labels ?? []).filter((l) => l.normalize("NFC") !== nfc);
}

/** A label occurrence plus the exact `~~` wrap around it, if there is one. */
export interface LabelMatch extends LabelOccurrence {
  /** Body offsets of `~~[name]~~` when a strikethrough pair wraps exactly the label, else `null`. */
  readonly wrap: { readonly from: number; readonly to: number } | null;
  /** The resolve time as written (FORMAT.md §6.4); null when open, not exactly wrapped, or without a stamp. */
  readonly resolvedAt: string | null;
  /** The label's stamp (right after the closing `~~`), body offsets; else null. */
  readonly stamp: StampSpan | null;
  /** A stamp right after the label's closing `]` or `~~` whether or not the label is resolved. */
  readonly after: StampSpan | null;
}

const refKey = (s: string): string => s.normalize("NFC").toLowerCase();

/** Link reference definitions `[label]: ...` of the body (not in code). */
function referenceDefinitions(lines: readonly ScannedLine[]): Set<string> {
  const defs = new Set<string>();
  for (const l of lines) {
    if (l.kind !== "text") continue;
    const m = /^ {0,3}\[([^\]\\]+)\]:/.exec(l.text);
    if (m) defs.add(refKey(m[1]!));
  }
  return defs;
}

/**
 * Finds the labels of `body` in order. `body` is the note text after the
 * frontmatter. Names are compared after NFC normalization; `name` is the defined
 * label as given in `labelSet`. Offsets are UTF-16 indices into `body`.
 */
export function findLabelMatches(body: string, labelSet: LabelSet): LabelMatch[] {
  if (labelSet.length === 0 || !body.includes("[")) return [];
  const byNfc = new Map<string, string>();
  for (const n of labelSet) if (n !== "") byNfc.set(n.normalize("NFC"), n);
  return scanLabelMatches(body, (nfc) => byNfc.get(nfc));
}

/**
 * A syntactically valid label name (FORMAT.md section 5.4): the same rule as a defined label's name (not empty, no
 * whitespace at either end, no brackets, line breaks or lone surrogates).
 */
const isValidLabelName = (nfc: string): boolean => labelNameProblem(nfc) === null;

/**
 * The bracket names of `body` that would be labels if each one were defined, in order, NFC, unique. It is the
 * same scan as `findLabelMatches` (code, escapes, links, images, note links and reference definitions are
 * skipped) with "defined" replaced by "a valid name", so for any set S: the names of
 * `findLabelMatches(body, S)` equal `labelCandidates(body)` restricted to S. It does not depend on the
 * defined set, so an index built from it never needs rebuilding when labels change. Checkboxes (`[x]`) and
 * footnotes (`[^1]`) are candidates here like any other name; callers intersect with the defined set.
 */
export function labelCandidates(body: string): string[] {
  if (!body.includes("[")) return [];
  const seen = new Set<string>();
  for (const m of scanLabelMatches(body, (nfc) => (isValidLabelName(nfc) ? nfc : undefined))) {
    seen.add(m.name);
  }
  return [...seen];
}

/** The scanner shared by `findLabelMatches` and `labelCandidates`: `resolve` maps an NFC name to the label name, or undefined. */
function scanLabelMatches(
  body: string,
  resolve: (nfcName: string) => string | undefined,
): LabelMatch[] {
  const lines = scanBody(body);
  const defs = referenceDefinitions(lines);
  const found: LabelMatch[] = [];

  for (const run of buildRuns(lines)) {
    const s = run.text;
    const { brackets, strikes } = tokenizeRun(s);
    if (brackets.length === 0) continue;
    // Prefix counts: `[` characters, and `]` or backslash characters (neither can be in a link
    // reference definition label), before each index of the run text.
    const opens = new Int32Array(s.length + 1);
    const stops = new Int32Array(s.length + 1);
    for (let k = 0; k < s.length; k++) {
      const ch = s[k];
      opens[k + 1] = opens[k]! + (ch === "[" ? 1 : 0);
      stops[k + 1] = stops[k]! + (ch === "]" || ch === "\\" ? 1 : 0);
    }
    const closeOf = new Map<number, number>();
    for (const b of brackets) closeOf.set(b.open, b.close);
    /** The reference key of the text between `from` and `to`; "" when it cannot name a definition. */
    const keyOf = (from: number, to: number): string | null =>
      stops[to]! - stops[from]! > 0 ? null : refKey(s.slice(from, to));
    // A bracket pair is link text when `(` follows its `]`, when it is followed by `[ref]` /
    // `[]` naming a link reference definition, or when it names one itself.
    const isLink = (b: { open: number; close: number }): boolean => {
      const ownKey = keyOf(b.open + 1, b.close);
      if (s[b.close + 1] === "(" || (ownKey !== null && defs.has(ownKey))) return true;
      if (s[b.close + 1] !== "[") return false;
      const refClose = closeOf.get(b.close + 1);
      if (refClose === undefined) return false;
      const key = refClose === b.close + 2 ? ownKey : keyOf(b.close + 2, refClose);
      return key !== null && defs.has(key);
    };
    // Bracket pairs nest or are disjoint, so a pair lies inside a link pair exactly when its `[`
    // does. Built on first use.
    let inLink: Int32Array | null = null;
    const insideLink = (pos: number): boolean => {
      if (inLink === null) {
        const diff = new Int32Array(s.length + 2);
        for (const b of brackets) {
          if (!isLink(b)) continue;
          diff[b.open]!++;
          diff[b.close + 1]!--;
        }
        for (let k = 1; k < diff.length; k++) diff[k]! += diff[k - 1]!;
        inLink = diff;
      }
      return inLink[pos]! > 0;
    };
    // The strikethrough pair with the last opener at or before `pos` (pairs are disjoint, in order).
    const strikeBefore = (pos: number): StrikePair | undefined => {
      let lo = 0;
      let hi = strikes.length - 1;
      let at: StrikePair | undefined;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (strikes[mid]!.open <= pos) {
          at = strikes[mid];
          lo = mid + 1;
        } else hi = mid - 1;
      }
      return at;
    };
    for (const b of brackets) {
      // `[name]` directly wrapped by another pair, as in `[[name]]`, is a note link (§6.3), not a label.
      if (
        b.image ||
        opens[b.close]! - opens[b.open + 1]! > 0 ||
        closeOf.get(b.open - 1) === b.close + 1
      ) {
        continue;
      }
      const name = resolve(s.slice(b.open + 1, b.close).normalize("NFC"));
      if (name === undefined) continue;
      if (insideLink(b.open)) continue;
      const st = strikeBefore(b.open - 2);
      const resolved = st !== undefined && st.close >= b.close + 1;
      const exact = st !== undefined && st.open + 2 === b.open && st.close === b.close + 1;
      const to = run.offsets[b.close]! + 1;
      const wrap = exact ? { from: run.offsets[st.open]!, to: run.offsets[st.close]! + 2 } : null;
      const after = stampFrom(body, wrap ? wrap.to : to);
      const stamp = wrap ? after : null;
      found.push({
        name,
        resolved,
        from: run.offsets[b.open]!,
        to,
        wrap,
        resolvedAt: stamp ? stamp.time : null,
        stamp,
        after,
      });
    }
  }
  found.sort((a, b) => a.from - b.from);
  return found;
}

/** Labels of `body` in order (see `findLabelMatches`). */
export function findLabels(body: string, labelSet: LabelSet): LabelOccurrence[] {
  return findLabelMatches(body, labelSet).map(({ name, resolved, from, to }) => ({
    name,
    resolved,
    from,
    to,
  }));
}
