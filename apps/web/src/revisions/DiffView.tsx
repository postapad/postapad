// Line diff of two exact note texts. Every line is rendered as a text node (never HTML): removed lines in <del>,
// added lines in <ins>, unchanged runs folded with a button to show them. Line endings other than LF are shown on
// changed lines, so a CRLF-only or final-newline change is visible.
import { diffLines, foldDiff, lineEnding, type DiffLine } from "@postapad/core";
import { useMemo, useState } from "preact/hooks";
import { t } from "../i18n";
import { AuthorLine } from "./AuthorChips";
import type { DiffAuthors } from "./authors";

function endingMark(line: DiffLine): string | null {
  if (line.kind === "same") return null;
  switch (lineEnding(line.text)) {
    case "\r\n":
      return "CRLF";
    case "\r":
      return "CR";
    case "":
      return t("history.diff.noNewline", "no line break");
    default:
      return null;
  }
}

export function Line({ line }: { line: DiffLine }) {
  const text = line.text.slice(0, line.text.length - lineEnding(line.text).length);
  const mark = endingMark(line);
  const body = (
    <>
      <span class="diff-sign" aria-hidden="true">
        {line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}
      </span>
      <span class="diff-text">{text}</span>
      {mark && <span class="diff-eol">{mark}</span>}
    </>
  );
  if (line.kind === "add")
    return (
      <ins class="diff-line diff-add" data-kind="add">
        {body}
      </ins>
    );
  if (line.kind === "del")
    return (
      <del class="diff-line diff-del" data-kind="del">
        {body}
      </del>
    );
  return (
    <div class="diff-line diff-same" data-kind="same">
      {body}
    </div>
  );
}

export function DiffView({
  before,
  after,
  authors = null,
}: {
  before: string;
  after: string;
  /** Who made the changes shown, when the revisions record it: a "Changed by" line in the header. */
  authors?: DiffAuthors | null;
}) {
  const diff = useMemo(() => diffLines(before, after), [before, after]);
  const blocks = useMemo(() => foldDiff(diff.lines), [diff]);
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  if (diff.added === 0 && diff.removed === 0)
    return (
      <p class="diff-empty" data-testid="history-diff-empty">
        {t("history.diff.none", "No differences.")}
      </p>
    );
  return (
    <div class="diff" data-testid="history-diff">
      {authors && <AuthorLine authors={authors} />}
      <p class="diff-stats" data-testid="history-diff-stats">
        {t("history.diff.stats", "{added} lines added, {removed} lines removed", {
          added: diff.added,
          removed: diff.removed,
        })}
        {diff.coarse &&
          " " +
            t(
              "history.diff.coarse",
              "(too many changes to match line by line; shown as one block)",
            )}
      </p>
      <div class="diff-lines">
        {blocks.map((b) =>
          b.kind === "lines" || open.has(b.start) ? (
            <div key={b.start}>
              {(b.kind === "lines" ? b.lines : diff.lines.slice(b.start, b.start + b.count)).map(
                (line, i) => (
                  <Line key={i} line={line} />
                ),
              )}
            </div>
          ) : (
            <button
              key={b.start}
              type="button"
              class="diff-fold btn btn--ghost btn--sm"
              onClick={() => setOpen(new Set([...open, b.start]))}
            >
              {t("history.diff.fold", "Show {count} unchanged lines", { count: b.count })}
            </button>
          ),
        )}
      </div>
    </div>
  );
}
