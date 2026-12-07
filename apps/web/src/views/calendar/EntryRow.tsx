// One due or start entry in the calendar's side list and in the Due roll-up: a checkbox for a task (toggled in the
// note, with its resolve stamp), the date, the line text and a link that opens the note at that line.
import { t, useLang } from "../../i18n";
import { Icon } from "../../icons/Icon";
import { stampNow } from "../../labels/stamp";
import { requestReveal } from "../../editor/reveal";
import { openNote } from "../../notes/store";
import { formatTime } from "../../dates/format";
import { planToggleCheck, type ScannedNote } from "../aggregate";
import { closeViews } from "../store";
import { Snippet } from "../SnippetText";
import type { DateEntry } from "./model";

/** Open the note of an entry at its line and close the overlay. */
export function goToEntry(e: Pick<DateEntry, "noteId" | "line">): void {
  if (e.line !== null) requestReveal({ id: e.noteId, line: e.line });
  void openNote(e.noteId);
  closeViews();
}

/** The mark before a due (calendar icon) or start entry. */
export function DateSign({ which }: { which: DateEntry["which"] }) {
  return which === "due" ? <Icon name="calendar" size="sm" /> : <Icon name="start" size="sm" />;
}

/** The mark before a row that has no checkbox: a small sheet of paper (the date icon sits beside the date). */
function NoteSign() {
  return (
    <svg
      class="icon icon--sm"
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      data-icon="note"
    >
      <path d="M6.5 3.5h7l4 4v13h-11z M13.5 3.5v4h4 M9 12.5h6 M9 16h6" />
    </svg>
  );
}

export type RunPlan = (plan: (text: string) => string | null, id: string) => void;

export function entryLabel(e: DateEntry): string {
  return e.text !== ""
    ? e.text
    : e.noteTitle !== ""
      ? e.noteTitle
      : t("sidebar.untitled", "Untitled");
}

export function EntryRow({
  entry,
  note,
  names,
  run,
  showDay = true,
}: {
  entry: DateEntry;
  note: ScannedNote | undefined;
  names: string[];
  run: RunPlan;
  showDay?: boolean;
}) {
  const lang = useLang();
  const hit =
    entry.kind === "task" && entry.checkbox !== null
      ? note?.scan.checks[entry.checkbox]
      : undefined;
  return (
    <li
      class="views-row cal-entry"
      data-testid="cal-entry"
      data-overdue={entry.overdue ? "true" : undefined}
      data-done={entry.status === "done" ? "true" : undefined}
      data-which={entry.which}
    >
      {hit ? (
        <input
          type="checkbox"
          class="views-check"
          data-testid="cal-toggle"
          checked={hit.checked}
          aria-label={hit.text}
          onChange={() =>
            run((text) => planToggleCheck(text, hit, stampNow(), names), entry.noteId)
          }
        />
      ) : (
        <span class="cal-sign" aria-hidden="true">
          <NoteSign />
        </span>
      )}
      <span class="views-main">
        <button
          type="button"
          class="cal-open"
          data-testid="cal-open"
          title={t("calendar.open", "Open in the note")}
          onClick={() => goToEntry(entry)}
        >
          <Snippet text={entryLabel(entry)} plain />
        </button>
        {(showDay || entry.overdue) && (
          <span class="cal-when">
            {showDay && (
              <time class="views-time cal-time" dateTime={entry.time}>
                <DateSign which={entry.which} /> {formatTime(entry.time, lang)}
              </time>
            )}
            {entry.overdue && (
              <span class="cal-badge" data-testid="cal-overdue-badge">
                {t("calendar.overdue", "Overdue")}
              </span>
            )}
          </span>
        )}
        {entry.kind !== "note" && entry.noteTitle !== "" && (
          <span class="cal-note">{entry.noteTitle}</span>
        )}
      </span>
    </li>
  );
}
