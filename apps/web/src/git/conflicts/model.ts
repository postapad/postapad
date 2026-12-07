// Pure rules of conflict resolution (docs/GIT-SYNC.md section 7, row `conflict-resolution`). No DOM, no storage.
// The `Conflict:` note holds the local version; the original (remote) note stays at its id. The two texts differ in
// their id, title and `updated` line, so the local text is first put back under the original's id and title: the
// diff then shows only what the user actually changed.
import {
  CONFLICT_COPY_TITLE_PREFIX,
  COPY_TITLE_MAX_CODE_POINTS,
  diffLines,
  displayTitle,
  lineEnding,
  parseNote,
  updateMetadata,
} from "@postapad/core";

export type HunkChoice = "remote" | "local" | "both";

export type Segment =
  | { readonly kind: "same"; readonly lines: readonly string[] }
  | {
      readonly kind: "hunk";
      readonly remote: readonly string[];
      readonly local: readonly string[];
    };

export const isConflictTitle = (title: string): boolean =>
  title.startsWith(CONFLICT_COPY_TITLE_PREFIX);

/** The title a conflict copy was made from, as far as the 80 code point limit allows. */
export const originalTitleOf = (conflictTitle: string): string =>
  conflictTitle.slice(CONFLICT_COPY_TITLE_PREFIX.length);

/** Whether `title` is what the copy title of a note titled `title` would have become (truncated to 80 code points). */
export function sameOriginalTitle(conflictTitle: string, candidateTitle: string): boolean {
  if (!isConflictTitle(conflictTitle)) return false;
  const kept = Array.from(candidateTitle.normalize("NFC")).slice(0, COPY_TITLE_MAX_CODE_POINTS);
  return CONFLICT_COPY_TITLE_PREFIX + kept.join("") === conflictTitle.normalize("NFC");
}

/**
 * The local text under the original note's id and title. Falls back to the text as it is when the frontmatter
 * cannot be edited (the storage then keeps the id of the note it writes to).
 */
export function localAsOriginal(conflictText: string, remoteText: string): string {
  const remote = parseNote(remoteText);
  const id = remote.id;
  if (id === null) return conflictText;
  const title = remote.metadata.known.title;
  try {
    return updateMetadata(
      conflictText,
      { id, title: title !== undefined && title.trim() !== "" ? title : null },
      { allowIdChange: true },
    );
  } catch {
    return conflictText;
  }
}

/** The text of a "keep both" resolution: the `Conflict:` mark is dropped, the copy says it is the local copy. */
export function keptBothText(conflictText: string): string {
  const title = originalTitleOf(displayTitle(parseNote(conflictText)));
  try {
    return updateMetadata(conflictText, { title: `${title} (local copy)` });
  } catch {
    return conflictText;
  }
}

/** Splits the line diff from the remote to the local text into unchanged runs and hunks (changed regions). */
export function segments(remote: string, local: string): Segment[] {
  const out: Segment[] = [];
  for (const line of diffLines(remote, local).lines) {
    const last = out[out.length - 1];
    if (line.kind === "same") {
      if (last?.kind === "same") (last.lines as string[]).push(line.text);
      else out.push({ kind: "same", lines: [line.text] });
    } else {
      const h =
        last?.kind === "hunk"
          ? last
          : (out[out.push({ kind: "hunk", remote: [], local: [] }) - 1] as Segment & {
              kind: "hunk";
            });
      ((line.kind === "del" ? h.remote : h.local) as string[]).push(line.text);
    }
  }
  return out;
}

/** The result of the chosen sides, hunk by hunk (default: both). Line endings are the lines' own. */
export function buildResult(
  segs: readonly Segment[],
  choices: ReadonlyMap<number, HunkChoice>,
  fallback: HunkChoice = "both",
): string {
  let out = "";
  segs.forEach((s, i) => {
    if (s.kind === "same") out += s.lines.join("");
    else {
      const c = choices.get(i) ?? fallback;
      if (c !== "local") out += s.remote.join("");
      // A remote last line without a line break must not run into the local lines after it.
      if (c === "both" && s.remote.length > 0 && lineEnding(s.remote[s.remote.length - 1]!) === "")
        out += "\n";
      if (c !== "remote") out += s.local.join("");
    }
  });
  return out;
}
