// Revision authors in the history dialog: a chip per author (name plus the author's colour, the same one live
// presence uses), the author filter above the snapshot list, and the "Changed by" line of a diff. A colour never
// stands alone: the name is always shown next to it.
import { authorClass } from "../editor/collab/authors";
import { t } from "../i18n";
import type { DiffAuthors, HistoryAuthor } from "./authors";

/** The name shown for an author; authors saved without a name get a label for their kind. */
export function authorLabel(a: HistoryAuthor): string {
  if (a.name.trim() !== "") return a.name;
  switch (a.kind) {
    case "device":
      return t("history.author.device", "Unnamed device");
    case "external":
      return t("history.author.external", "Outside Postapad");
    case "server":
      return t("history.author.server", "Server");
  }
}

/** A tooltip saying where a named author's changes came from, when that is not a Postapad device. */
function kindHint(a: HistoryAuthor): string | undefined {
  if (a.kind === "external") return t("history.author.externalHint", "Changed outside Postapad");
  if (a.kind === "server") return t("history.author.serverHint", "Changed by a Postapad server");
  return undefined;
}

function chipClass(a: HistoryAuthor, base: string): string {
  return a.slot === null ? `${base} author-chip--plain` : `${base} ${authorClass(a.slot)}`;
}

export function AuthorChip({ author }: { author: HistoryAuthor }) {
  return (
    <span
      class={chipClass(author, "author-chip")}
      data-testid="history-author-chip"
      title={kindHint(author)}
    >
      <span class="author-dot" aria-hidden="true" />
      {authorLabel(author)}
    </span>
  );
}

/** One button per author plus "Everyone"; picking the active author again shows everyone. */
export function AuthorFilter({
  authors,
  value,
  onChange,
}: {
  authors: readonly HistoryAuthor[];
  value: string | null;
  onChange: (key: string | null) => void;
}) {
  return (
    <div
      class="history-filter"
      role="group"
      aria-labelledby="history-filter-label"
      data-testid="history-author-filter"
    >
      <span id="history-filter-label" class="history-filter-label">
        {t("history.filter", "Show snapshots by")}
      </span>
      <button
        type="button"
        class="author-chip author-chip--plain author-filter-btn"
        aria-pressed={value === null}
        data-testid="history-author-all"
        onClick={() => onChange(null)}
      >
        {t("history.filter.all", "Everyone")}
      </button>
      {authors.map((a) => (
        <button
          key={a.key}
          type="button"
          class={chipClass(a, "author-chip author-filter-btn")}
          aria-pressed={value === a.key}
          data-author-key={a.key}
          title={kindHint(a)}
          onClick={() => onChange(value === a.key ? null : a.key)}
        >
          <span class="author-dot" aria-hidden="true" />
          {authorLabel(a)}
        </button>
      ))}
    </div>
  );
}

/** "Changed by A, B" above a diff. */
export function AuthorLine({ authors }: { authors: DiffAuthors }) {
  return (
    <p class="diff-authors" data-testid="history-diff-authors">
      <span class="diff-authors-label">{t("history.diff.by", "Changed by")}</span>
      {authors.authors.map((a) => (
        <AuthorChip key={a.key} author={a} />
      ))}
      {authors.partial && (
        <span class="diff-authors-more">
          {t("history.diff.byUnknown", "and changes with no recorded author")}
        </span>
      )}
    </p>
  );
}
