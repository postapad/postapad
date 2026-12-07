// Which bracket names in a note are labels. The note index stores `labelCandidates` (every `[name]` the format
// scanner would accept if it were defined, FORMAT.md 6.2); a name is shown or searched as a label only when it is
// also defined. Every read site (dashboard chips and filter, `label:` search, AI vault lists) goes through here so
// undefined bracket text never shows up as a label. Pure and DOM-free.

/** What the index keeps of a note's bracket names; `null` until the note text is indexed. */
export interface WithLabelCandidates {
  readonly labelCandidates: readonly string[] | null;
  /** The note's own local labels (frontmatter `labels`, FORMAT.md 6.2), NFC; absent = none. */
  readonly localLabels?: readonly string[];
}

/**
 * The label names that apply inside `entry`: the vault's defined names plus the note's own local labels. This is
 * the one place a per-note label scope joins the global one. Use it where one note is looked at (the `label:`
 * search); lists of the vault's labels (dashboard chips and filter, AI vault lists) pass the global names
 * straight to `definedLabelsOf`, so a local label never shows there.
 */
export function definedNamesFor(
  entry: WithLabelCandidates,
  globalNames: readonly string[],
): readonly string[] {
  const local = entry.localLabels ?? [];
  if (local.length === 0) return globalNames;
  const known = new Set(globalNames.map((n) => n.normalize("NFC")));
  const extra = local.filter((n) => !known.has(n));
  return extra.length === 0 ? globalNames : [...globalNames, ...extra];
}

/** The defined labels among the note's bracket names, in note order (`null` = not indexed yet). */
export function definedLabelsOf(
  entry: WithLabelCandidates,
  defined: readonly string[],
): string[] | null {
  if (entry.labelCandidates === null) return null;
  if (entry.labelCandidates.length === 0 || defined.length === 0) return [];
  const names = new Set(defined.map((n) => n.normalize("NFC")));
  return entry.labelCandidates.filter((c) => names.has(c));
}
