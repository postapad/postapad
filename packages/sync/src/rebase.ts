// Rebasing a live note onto a text that changed outside the session (docs/SYNC.md section 6): the file watcher,
// a git pull, another app, or the offline fallback merge. Body changes become whole-line replacements, frontmatter
// changes per-key sets; a change the key model cannot express needs a new lineage. Pure TypeScript over Yjs.

import type * as Y from "yjs";
import { diffLines } from "@postapad/core";
import { ORIGIN, applyFm, bodyOf, materialize, prefix0Of, readFm } from "./doc";
import {
  fmOfPrefix,
  joinNote,
  materializePrefix,
  materializeText,
  splitPrefix,
  type FmMap,
} from "./materialize";

/** Replace `before[from, to)` with `text`. Offsets are UTF-16 code units of the old body. */
export interface BodyHunk {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

/**
 * Whole-line hunks that turn `before` into `after` (docs/SYNC.md 6.2), in ascending order. Every boundary is a
 * line start, so no hunk splits a `\r\n` or a surrogate pair. Lines keep their exact line endings.
 */
export function bodyHunks(before: string, after: string): BodyHunk[] {
  const out: BodyHunk[] = [];
  let at = 0;
  let cur: { from: number; to: number; text: string } | null = null;
  for (const l of diffLines(before, after).lines) {
    if (l.kind === "same") {
      if (cur) out.push(cur);
      cur = null;
      at += l.text.length;
    } else {
      cur ??= { from: at, to: at, text: "" };
      if (l.kind === "del") {
        cur.to += l.text.length;
        at += l.text.length;
      } else cur.text += l.text;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** What a rebase onto `file` needs (docs/SYNC.md 6.1). */
export type RebasePlan =
  | { readonly kind: "same" }
  /** `fm` is `null` when the frontmatter keys stay as they are. */
  | { readonly kind: "apply"; readonly fm: Map<string, string> | null; readonly body: string }
  | { readonly kind: "new-lineage" };

/** Plans a rebase of the state (`prefix0`, `fm`, `body`) onto `file`. Pure. */
export function planRebase(prefix0: string, fm: FmMap, body: string, file: string): RebasePlan {
  if (materializeText(prefix0, fm, body) === file) return { kind: "same" };
  const split = splitPrefix(file);
  if (joinNote(materializePrefix(prefix0, fm), split.body) === file) {
    return { kind: "apply", fm: null, body: split.body };
  }
  if (fmOfPrefix(prefix0) === null) return { kind: "new-lineage" };
  const next = fmOfPrefix(split.prefix);
  if (next === null) return { kind: "new-lineage" };
  if (joinNote(materializePrefix(prefix0, next), split.body) !== file)
    return { kind: "new-lineage" };
  return { kind: "apply", fm: next, body: split.body };
}

export interface RebaseResult {
  readonly kind: "same" | "applied" | "new-lineage";
}

/**
 * Makes `materialize(doc) === file` with one transaction of origin `origin` (default `external`), or returns
 * `new-lineage` and changes nothing. Throws when the result would not equal `file` (a bug, never expected).
 */
export function rebase(doc: Y.Doc, file: string, origin: unknown = ORIGIN.external): RebaseResult {
  const text = bodyOf(doc);
  const plan = planRebase(prefix0Of(doc), readFm(doc), text.toJSON(), file);
  if (plan.kind !== "apply") return { kind: plan.kind };
  const hunks = bodyHunks(text.toJSON(), plan.body);
  doc.transact(() => {
    if (plan.fm) applyFm(doc, plan.fm, origin);
    for (let i = hunks.length - 1; i >= 0; i--) {
      const h = hunks[i]!;
      if (h.to > h.from) text.delete(h.from, h.to - h.from);
      if (h.text !== "") text.insert(h.from, h.text);
    }
  }, origin);
  if (materialize(doc) !== file) throw new Error("rebase did not reproduce the file text");
  return { kind: "applied" };
}
