// The calendar: a month grid of every note's and line's due and start dates, with the overdue items and the picked
// day's items beside it. Clicking an item opens the note at its line and closes the overlay.
import { useState } from "preact/hooks";
import { dayKey, todayOf } from "@postapad/core";
import { t, useLang } from "../../i18n";
import { getLabelDefs } from "../../labels/store";
import { formatDayLong } from "../../dates/format";
import { getHideResolved, getRollup } from "../store";
import { buildEntries, byDay, monthGrid, shiftMonth, weekStartOf } from "./model";
import { EntryRow, entryLabel, goToEntry, type RunPlan } from "./EntryRow";
import { HideDone } from "./HideDone";
import "./calendar.css";

const CELL_ITEMS = 3;

export function CalendarView({ run }: { run: RunPlan }) {
  const lang = useLang();
  const ctx = { now: Date.now() };
  const today = todayOf(ctx);
  const [month, setMonth] = useState(`${today.slice(0, 7)}-01`);
  const [picked, setPicked] = useState(today);
  const { notes, pending } = getRollup();
  const names = getLabelDefs().map((l) => l.name);
  const entries = buildEntries(notes, ctx, { showDone: !getHideResolved() });
  const days = byDay(entries);
  const noteOf = new Map(notes.map((n) => [n.id, n]));
  const weeks = monthGrid(month, weekStartOf(lang));
  const monthLabel = new Intl.DateTimeFormat(lang, {
    timeZone: "UTC",
    year: "numeric",
    month: "long",
  }).format(new Date(`${month}T00:00:00Z`));
  const weekdays = weeks[0]!.map((d) =>
    new Intl.DateTimeFormat(lang, { timeZone: "UTC", weekday: "short" }).format(
      new Date(`${d}T00:00:00Z`),
    ),
  );
  const overdue = entries.filter((e) => e.overdue);
  const pickedEntries = days.get(picked) ?? [];
  const go = (m: string): void => setMonth(m);

  return (
    <div data-testid="calendar-view" class="cal">
      <div class="views-filters cal-bar">
        <button
          type="button"
          data-testid="cal-prev"
          aria-label={t("calendar.prev", "Previous month")}
          onClick={() => go(shiftMonth(month, -1))}
        >
          ‹
        </button>
        <strong class="cal-month" data-testid="cal-month" aria-live="polite">
          {monthLabel}
        </strong>
        <button
          type="button"
          data-testid="cal-next"
          aria-label={t("calendar.next", "Next month")}
          onClick={() => go(shiftMonth(month, 1))}
        >
          ›
        </button>
        <button
          type="button"
          data-testid="cal-today"
          onClick={() => {
            go(`${today.slice(0, 7)}-01`);
            setPicked(today);
          }}
        >
          {t("calendar.today", "Today")}
        </button>
        <HideDone />
        {pending && notes.length === 0 && (
          <span class="views-empty">{t("views.loading", "Reading notes...")}</span>
        )}
      </div>
      <div class="cal-layout">
        <div class="cal-grid" role="grid" aria-label={monthLabel}>
          <div class="cal-row cal-head" role="row">
            {weekdays.map((w, i) => (
              <div class="cal-weekday" role="columnheader" key={i}>
                {w}
              </div>
            ))}
          </div>
          {weeks.map((week) => (
            <div class="cal-row" role="row" key={week[0]}>
              {week.map((d) => {
                const list = days.get(d) ?? [];
                return (
                  <div
                    class="cal-cell"
                    role="gridcell"
                    key={d}
                    data-testid="cal-day"
                    data-day={d}
                    data-today={d === today ? "true" : undefined}
                    data-outside={d.slice(0, 7) !== month.slice(0, 7) ? "true" : undefined}
                    data-picked={d === picked ? "true" : undefined}
                  >
                    <button
                      type="button"
                      class="cal-daynum"
                      data-testid="cal-pick"
                      aria-label={formatDayLong(d, lang, ctx)}
                      aria-pressed={d === picked}
                      onClick={() => setPicked(d)}
                    >
                      {Number(d.slice(8))}
                    </button>
                    {list.slice(0, CELL_ITEMS).map((e) => (
                      <button
                        type="button"
                        key={e.key}
                        class="cal-item"
                        data-testid="cal-item"
                        data-overdue={e.overdue ? "true" : undefined}
                        data-done={e.status === "done" ? "true" : undefined}
                        data-which={e.which}
                        title={entryLabel(e)}
                        onClick={() => goToEntry(e)}
                      >
                        {e.which === "due" ? "📅" : "🛫"} {entryLabel(e)}
                      </button>
                    ))}
                    {list.length > CELL_ITEMS && (
                      <button
                        type="button"
                        class="cal-more"
                        data-testid="cal-more"
                        onClick={() => setPicked(d)}
                      >
                        {t("calendar.more", "+{n} more", { n: list.length - CELL_ITEMS })}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        <aside class="cal-side">
          <section class="views-group" data-testid="cal-overdue">
            <h3 class="views-group-title">
              {t("calendar.overdue", "Overdue")} <span class="views-count">{overdue.length}</span>
            </h3>
            <ul class="views-list">
              {overdue.map((e) => (
                <EntryRow
                  key={e.key}
                  entry={e}
                  note={noteOf.get(e.noteId)}
                  names={names}
                  run={run}
                />
              ))}
            </ul>
          </section>
          <section class="views-group" data-testid="cal-day-list" data-day={picked}>
            <h3 class="views-group-title">{formatDayLong(picked, lang, ctx)}</h3>
            {pickedEntries.length === 0 ? (
              <p class="views-empty">{t("calendar.nothing", "Nothing on this day.")}</p>
            ) : (
              <ul class="views-list">
                {pickedEntries.map((e) => (
                  <EntryRow
                    key={e.key}
                    entry={e}
                    note={noteOf.get(e.noteId)}
                    names={names}
                    run={run}
                    showDay={false}
                  />
                ))}
              </ul>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}

/** Used by tests and the day cell label: today on this device. */
export const deviceToday = (): string => dayKey(Date.now());
