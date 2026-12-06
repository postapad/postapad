// The dated facts of a note for search (`due:`, `start:`, `has:due`), read from its text (FORMAT.md 6.7).
// Pure TypeScript: no DOM, Node or Electron APIs.
import { findDatedItems } from "../content/dates";
import { markdownBody } from "../content/markdown-body";
import { isDateOrDateTime } from "../format/constants";
import { parseNote } from "../format/parse";
import { findLabelMatches } from "../content/labels";
import { LABEL_RE, foldSearch, type SearchDateFact } from "./parse";

/**
 * The note's own `start` / `due` and those of its dated lines that are not done. `labelNames` decides which
 * `[name]` are labels (a labelled line is open until all its labels are resolved; without the set a line with
 * labels counts as a plain dated line). A note without any date sign or key costs one substring check.
 */
export function extractSearchDates(
  text: string,
  labelNames: readonly string[] = [],
): SearchDateFact[] {
  const mark = text.includes("📅") || text.includes("🛫");
  const key = text.includes("due:") || text.includes("start:");
  if (!mark && !key) return [];
  const note = parseNote(text);
  const out: SearchDateFact[] = [];
  const own = note.metadata.known;
  if (own.start && isDateOrDateTime(own.start))
    out.push({ kind: "start", time: own.start, state: "note" });
  if (own.due && isDateOrDateTime(own.due)) out.push({ kind: "due", time: own.due, state: "note" });
  if (!mark) return out;
  const body = markdownBody(note);
  let guess: ReturnType<typeof findLabelMatches> | null = null;
  for (const item of findDatedItems(body, labelNames)) {
    if (item.status === "done") continue;
    const state = item.status === "open" ? "open" : "plain";
    let brackets: SearchDateFact["brackets"];
    if (state === "plain" && item.kind === "line" && item.labels === 0 && body.includes("[")) {
      // Every `[name]` could be a label: record each with its resolved state, so the label set that is current
      // when a search runs decides (the index never waits for the definitions to load).
      guess ??= findLabelMatches(body, [
        ...new Set([...body.matchAll(LABEL_RE)].map((m) => m[1]!)),
      ]);
      const here = guess.filter((m) => m.from >= item.from && m.from < item.to);
      if (here.length > 0)
        brackets = here.map((m) => ({ name: foldSearch(m.name.trim()), resolved: m.resolved }));
    }
    const extra = brackets ? { brackets } : {};
    if (item.start?.valid) out.push({ kind: "start", time: item.start.time, state, ...extra });
    if (item.due?.valid) out.push({ kind: "due", time: item.due.time, state, ...extra });
  }
  return out;
}
