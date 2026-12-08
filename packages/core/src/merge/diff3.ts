// Line-based three-way merge (docs/GIT-SYNC.md section 5.3, docs/SYNC.md section 8) on top of the core line
// diff. Lines keep their own line ending, so untouched lines stay byte-exact. Conflict markers are never
// produced: an overlap is reported. Pure TypeScript: no DOM, Node or Electron APIs.

import { diffLines, linesWithEndings } from "../revisions/diff";

/** Input of the line-based three-way merge. Texts are exact (no line-ending normalization). */
export interface Diff3Input {
  readonly base: string;
  readonly local: string;
  readonly remote: string;
}

/** Replaces `base[start, end)` with `lines`. */
interface Hunk {
  readonly start: number;
  readonly end: number;
  readonly lines: readonly string[];
  readonly side: "local" | "remote";
}

function hunksOf(base: string, other: string, side: Hunk["side"]): Hunk[] {
  const out: Hunk[] = [];
  let at = 0;
  let cur: { start: number; end: number; lines: string[] } | null = null;
  const close = (): void => {
    if (cur) out.push({ ...cur, side });
    cur = null;
  };
  for (const l of diffLines(base, other).lines) {
    if (l.kind === "same") {
      close();
      at++;
    } else {
      cur ??= { start: at, end: at, lines: [] };
      if (l.kind === "del") {
        cur.end++;
        at++;
      } else cur.lines.push(l.text);
    }
  }
  close();
  return out;
}

const sameLines = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** The merged text, or `null` when hunks overlap in a way that is not the same change on both sides. */
export function diff3Merge(input: Diff3Input): string | null {
  const { base, local, remote } = input;
  if (local === remote) return local;
  if (local === base) return remote;
  if (remote === base) return local;
  const baseLines = linesWithEndings(base);
  const hunks = [...hunksOf(base, local, "local"), ...hunksOf(base, remote, "remote")].sort(
    (a, b) => a.start - b.start || a.end - b.end || (a.side < b.side ? -1 : 1),
  );
  const out: string[] = [];
  let pos = 0;
  for (let i = 0; i < hunks.length;) {
    let end = hunks[i]!.end;
    const start = hunks[i]!.start;
    let j = i + 1;
    while (
      j < hunks.length &&
      (hunks[j]!.start < end || (hunks[j]!.start === end && end === start))
    ) {
      end = Math.max(end, hunks[j]!.end);
      j++;
    }
    const cluster = hunks.slice(i, j);
    let chosen: Hunk;
    if (cluster.length === 1) chosen = cluster[0]!;
    else {
      const [a, b] = cluster;
      const identical =
        cluster.length === 2 &&
        a!.side !== b!.side &&
        a!.start === b!.start &&
        a!.end === b!.end &&
        sameLines(a!.lines, b!.lines);
      if (!identical) return null;
      chosen = a!;
    }
    for (let k = pos; k < chosen.start; k++) out.push(baseLines[k]!);
    out.push(...chosen.lines);
    pos = chosen.end;
    i = j;
  }
  for (let k = pos; k < baseLines.length; k++) out.push(baseLines[k]!);
  return out.join("");
}
