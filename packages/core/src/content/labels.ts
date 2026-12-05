// Label detection (FORMAT.md §6.2). A label is `[name]` where `name` is in the
// vault's defined label set; resolved = inside GFM strikethrough.
// Pure TypeScript: no DOM, Node or Electron APIs.

import type { LabelOccurrence } from "../format/types";
import { buildRuns, tokenizeRun } from "./inline";
import { scanBody, type ScannedLine } from "./scan";

/** The labels defined for the vault (names without brackets). */
export type LabelSet = readonly string[];

/** A label occurrence plus the exact `~~` wrap around it, if there is one. */
export interface LabelMatch extends LabelOccurrence {
  /** Body offsets of `~~[name]~~` when a strikethrough pair wraps exactly the label, else `null`. */
  readonly wrap: { readonly from: number; readonly to: number } | null;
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
  const lines = scanBody(body);
  const defs = referenceDefinitions(lines);
  const found: LabelMatch[] = [];

  for (const run of buildRuns(lines)) {
    const s = run.text;
    const { brackets, strikes } = tokenizeRun(s);
    // A bracket pair is link text when `(` follows its `]`, when it is followed by
    // `[ref]` / `[]` naming a link reference definition, or when it names one itself.
    const isLink = (b: { open: number; close: number }): boolean => {
      const own = s.slice(b.open + 1, b.close);
      if (s[b.close + 1] === "(" || defs.has(refKey(own))) return true;
      if (s[b.close + 1] !== "[") return false;
      const ref = brackets.find((r) => r.open === b.close + 1);
      if (!ref) return false;
      const refText = s.slice(ref.open + 1, ref.close);
      return defs.has(refKey(refText === "" ? own : refText));
    };
    const links = brackets.filter(isLink);
    // `[name]` directly wrapped by another pair, as in `[[name]]`, is a note link (§6.3), not a label.
    const wrapped = (b: { open: number; close: number }): boolean =>
      brackets.some((o) => o.open === b.open - 1 && o.close === b.close + 1);
    for (const b of brackets) {
      if (b.image || s.slice(b.open + 1, b.close).includes("[") || wrapped(b)) continue;
      const name = byNfc.get(s.slice(b.open + 1, b.close).normalize("NFC"));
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
