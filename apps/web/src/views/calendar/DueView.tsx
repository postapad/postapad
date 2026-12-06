// The Due roll-up: open work by date, as a list. Overdue first, then today and the days after; with "show done" on,
// earlier items (done ones and plain dated lines) follow. Tasks tick in place.
import { todayOf } from "@postapad/core";
import { t, useLang } from "../../i18n";
import { getLabelDefs } from "../../labels/store";
import { formatDayLong } from "../../dates/format";
import { getHideResolved, getRollup } from "../store";
import { buildAgenda, buildEntries, byDay, type DateEntry } from "./model";
import { EntryRow, type RunPlan } from "./EntryRow";
import { HideDone } from "./HideDone";
import "./calendar.css";

export function DueView({ run }: { run: RunPlan }) {
  const lang = useLang();
  const ctx = { now: Date.now() };
  const today = todayOf(ctx);
  const { notes, pending } = getRollup();
  const names = getLabelDefs().map((l) => l.name);
  const hide = getHideResolved();
  const entries = buildEntries(notes, ctx, { showDone: !hide }).filter((e) => e.which === "due");
  const agenda = buildAgenda(entries, ctx);
  const earlier = hide ? [] : entries.filter((e) => e.day < today && !e.overdue);
  const noteOf = new Map(notes.map((n) => [n.id, n]));
  const rows = (list: readonly DateEntry[]) =>
    list.map((e) => (
      <EntryRow key={e.key} entry={e} note={noteOf.get(e.noteId)} names={names} run={run} />
    ));
  if (pending && notes.length === 0)
    return <p class="views-empty">{t("views.loading", "Reading notes...")}</p>;
  return (
    <div data-testid="due-view">
      <div class="views-filters">
        <HideDone />
      </div>
      <section class="views-group" data-testid="due-overdue">
        <h3 class="views-group-title">
          {t("calendar.overdue", "Overdue")}{" "}
          <span class="views-count">{agenda.overdue.length}</span>
        </h3>
        <ul class="views-list">{rows(agenda.overdue)}</ul>
      </section>
      <section class="views-group" data-testid="due-today">
        <h3 class="views-group-title">
          {t("calendar.todayHeading", "Today")}{" "}
          <span class="views-count">{agenda.today.length}</span>
        </h3>
        <ul class="views-list">{rows(agenda.today)}</ul>
      </section>
      <section class="views-group" data-testid="due-upcoming">
        <h3 class="views-group-title">
          {t("calendar.upcoming", "Upcoming")}{" "}
          <span class="views-count">
            {agenda.upcoming.reduce((n, d) => n + d.entries.length, 0)}
          </span>
        </h3>
        {agenda.upcoming.map((d) => (
          <div key={d.day} data-day={d.day}>
            <h4 class="cal-dayhead">{formatDayLong(d.day, lang, ctx)}</h4>
            <ul class="views-list">{rows(d.entries)}</ul>
          </div>
        ))}
      </section>
      {!hide && earlier.length > 0 && (
        <section class="views-group" data-testid="due-earlier">
          <h3 class="views-group-title">
            {t("calendar.earlier", "Earlier")} <span class="views-count">{earlier.length}</span>
          </h3>
          {[...byDay(earlier)].reverse().map(([day, list]) => (
            <div key={day}>
              <h4 class="cal-dayhead">{formatDayLong(day, lang, ctx)}</h4>
              <ul class="views-list">{rows(list)}</ul>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
