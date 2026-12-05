// Private planning identifiers (task, decision, question, invariant, criterion and finding numbers) and the
// private planning repository name must not appear in commit messages of this public repository.
// The pattern is assembled from pieces so that this file does not contain its own matches.

const KINDS = ["T[0-9]", "D", "Q", "I", "AC", "F"];
const PATTERN = new RegExp(
  String.raw`\b(?:${KINDS.map((k) => `${k}-[0-9]+`).join("|")})\b|internal[-]docs|brain[s]torm`,
  "",
);

/** The first planning identifier found in `text`, or null. Lines starting with `#` (git comments) are ignored. */
export function findPlanningId(text) {
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("#")) continue;
    const match = PATTERN.exec(line);
    if (match) return { id: match[0], line };
  }
  return null;
}
