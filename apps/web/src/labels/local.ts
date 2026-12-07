// Note-local labels (FORMAT.md 3.3 `labels`, 6.2): names a note's frontmatter makes labels in that note only.
// They work in the note itself (chips, resolve, stamps, the `label:` search) but never in lists of the vault's
// labels (dashboard, hotkey slots, AI vault lists). Pure and DOM-free.
import { noteLabelSet, noteLocalLabels, parseNote } from "@postapad/core";

/** Longest frontmatter read for local labels while editing; a longer block counts as none (it is kept as written). */
const MAX_HEAD = 64 * 1024;

/** The local labels of a note text (NFC, unique, file order); `[]` without a frontmatter `labels` key. */
export function localLabelsOfText(text: string): string[] {
  const head = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; // a BOM may precede the block
  if (!head.startsWith("---") || !text.includes("labels")) return [];
  return noteLocalLabels(
    parseNote(text.length > MAX_HEAD ? text.slice(0, MAX_HEAD) : text).metadata.known,
  );
}

/** The label names that apply in a note text: the vault's `globalNames` plus the note's local labels. */
export function labelNamesInText(text: string, globalNames: readonly string[]): string[] {
  const local = localLabelsOfText(text);
  return local.length === 0 ? [...globalNames] : noteLabelSet({ labels: local }, globalNames);
}

/** Whether `a` and `b` hold the same names in the same order. */
export const sameNames = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((n, i) => n === b[i]);
