// One due or start entry in the calendar's side list and in the Due roll-up: a checkbox for a task (toggled in the
// note, with its resolve stamp), the date, the line text and a link that opens the note at that line.
import { t, useLang } from "../../i18n";
import { stampNow } from "../../labels/stamp";
import { requestReveal } from "../../editor/reveal";
import { openNote } from "../../notes/store";
import { formatTime } from "../../dates/format";
import { planToggleCheck, type ScannedNote } from "../aggregate";
import { closeViews } from "../store";
import type { DateEntry } from "./model";

/** Open the note of an entry at its line and close the overlay. */
export function goToEntry(e: Pick<DateEntry, "noteId" | "line">): void {
  if (e.line !== null) requestReveal({ id: e.noteId, line: e.line });
  void openNote(e.noteId);
  closeViews();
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
  const sign = entry.which === "due" ? "📅" : "🛫";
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
          {sign}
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
          {entryLabel(entry)}
        </button>
        {showDay && (
          <time class="views-time cal-time" dateTime={entry.time}>
            {sign} {formatTime(entry.time, lang)}
          </time>
        )}
        {entry.overdue && (
          <span class="cal-badge" data-testid="cal-overdue-badge">
            {t("calendar.overdue", "Overdue")}
          </span>
        )}
        {entry.kind !== "note" && entry.noteTitle !== "" && (
          <span class="cal-note">{entry.noteTitle}</span>
        )}
      </span>
    </li>
  );
}
