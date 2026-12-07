// The calendar: a month grid of every note's and line's due and start dates, with the overdue items and the picked
// day's items beside it. Clicking an item opens the note at its line and closes the overlay.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { addDays, dayKey, todayOf } from "@postapad/core";
import { t, useLang } from "../../i18n";
import { isImeProcessKey } from "../../ime-key";
import { showToast } from "../../shell/toast";
import { canWrite } from "../../notes";
import { getLabelDefs } from "../../labels/store";
import { formatDayLong } from "../../dates/format";
import { getHideResolved, getRollup } from "../store";
import type { WriteResult } from "../writeback";
import { useSlideOnChange } from "../../motion-content/motion";
import {
  addMonths,
  buildEntries,
  byDay,
  monthGrid,
  shiftMonth,
  weekOf,
  weekStartOf,
  type DateEntry,
} from "./model";
import { movedTime, setEntryTime } from "./reschedule";
import { DateSign, EntryRow, entryLabel, goToEntry, type RunPlan } from "./EntryRow";
import { HideDone } from "./HideDone";
import "./calendar.css";

const CELL_ITEMS = 3;

/** Slide direction between two grid keys "<mode> <first day>": later dates come in from the right. */
const slideOrder = (a: string, b: string): number => {
  const [ma = "", da = ""] = a.split(" ");
  const [mb = "", db = ""] = b.split(" ");
  return ma !== mb ? 0 : da.localeCompare(db);
};
const DRAG_TYPE = "application/x-postapad-entry";

type Mode = "month" | "week";

export function CalendarView({ run, report }: { run: RunPlan; report?: (r: WriteResult) => void }) {
  const lang = useLang();
  const [mode, setMode] = useState<Mode>("month");
  const gridRef = useRef<HTMLDivElement>(null);
  const focusPick = useRef(false);
  const focusOpen = useRef(false);
  const [dropDay, setDropDay] = useState<string | null>(null);
  const ctx = { now: Date.now() };
  const today = todayOf(ctx);
  const [month, setMonth] = useState(`${today.slice(0, 7)}-01`);
  const [picked, setPicked] = useState(today);
  const { notes, pending } = getRollup();
  const names = getLabelDefs().map((l) => l.name);
  const entries = buildEntries(notes, ctx, { showDone: !getHideResolved() });
  const days = byDay(entries);
  const noteOf = new Map(notes.map((n) => [n.id, n]));
  const firstDay = weekStartOf(lang);
  const weeks = mode === "week" ? [weekOf(picked, firstDay)] : monthGrid(month, firstDay);
  // Cubical motion: the grid slides in from the side the new month (or week) comes from.
  useSlideOnChange(gridRef, `${mode} ${weeks[0]?.[0] ?? month}`, slideOrder);
  const fmt = (opts: Intl.DateTimeFormatOptions, day: string): string =>
    new Intl.DateTimeFormat(lang, { timeZone: "UTC", ...opts }).format(
      new Date(`${day}T00:00:00Z`),
    );
  const monthLabel =
    mode === "week"
      ? `${fmt({ month: "short", day: "numeric" }, weeks[0]![0]!)} – ${fmt(
          { month: "short", day: "numeric", year: "numeric" },
          weeks[0]![6]!,
        )}`
      : fmt({ year: "numeric", month: "long" }, month);
  const weekdays = weeks[0]!.map((d) =>
    new Intl.DateTimeFormat(lang, { timeZone: "UTC", weekday: "short" }).format(
      new Date(`${d}T00:00:00Z`),
    ),
  );
  const overdue = entries.filter((e) => e.overdue);
  const pickedEntries = days.get(picked) ?? [];
  const go = (m: string): void => setMonth(m);
  const step = (dir: -1 | 1): void => {
    if (mode === "week") {
      const next = addDays(picked, 7 * dir);
      setPicked(next);
      setMonth(`${next.slice(0, 7)}-01`);
    } else go(shiftMonth(month, dir));
  };
  /** Moves the keyboard cursor (the picked day) and keeps it visible. */
  const moveTo = (day: string): void => {
    focusPick.current = true;
    setPicked(day);
    setMonth(`${day.slice(0, 7)}-01`);
  };
  useLayoutEffect(() => {
    if (!focusPick.current) return;
    focusPick.current = false;
    gridRef.current?.querySelector<HTMLElement>('[data-testid="cal-pick"][tabindex="0"]')?.focus();
  });
  // Enter on a day moves focus into its list; when the list is not rendered yet, it happens once it is.
  useLayoutEffect(() => {
    if (!focusOpen.current) return;
    const first = document.querySelector<HTMLElement>(
      '[data-testid="cal-day-list"] [data-testid="cal-open"]',
    );
    if (!first) return;
    focusOpen.current = false;
    first.focus();
  });

  const onGridKey = (e: KeyboardEvent): void => {
    if (e.isComposing || isImeProcessKey(e) || e.altKey || e.ctrlKey || e.metaKey) return;
    const target = e.target as HTMLElement;
    // Only the day-number buttons drive the grid; the items inside a cell keep their own keys.
    if (target.dataset.testid !== "cal-pick") return;
    focusOpen.current = false;
    let next: string | null = null;
    switch (e.key) {
      case "ArrowLeft":
        next = addDays(picked, -1);
        break;
      case "ArrowRight":
        next = addDays(picked, 1);
        break;
      case "ArrowUp":
        next = addDays(picked, -7);
        break;
      case "ArrowDown":
        next = addDays(picked, 7);
        break;
      case "PageUp":
        next = mode === "week" ? addDays(picked, -7) : addMonths(picked, -1);
        break;
      case "PageDown":
        next = mode === "week" ? addDays(picked, 7) : addMonths(picked, 1);
        break;
      case "Home":
        next = weekOf(picked, firstDay)[0]!;
        break;
      case "End":
        next = weekOf(picked, firstDay)[6]!;
        break;
      case "t":
        next = today;
        break;
      case "Enter":
      case " ": {
        // Open the day: the side list shows it; move into its first item.
        e.preventDefault();
        focusOpen.current = true;
        setPicked(picked);
        document
          .querySelector<HTMLElement>('[data-testid="cal-day-list"] [data-testid="cal-open"]')
          ?.focus();
        if (document.activeElement !== target) focusOpen.current = false;
        return;
      }
    }
    if (next === null) return;
    e.preventDefault();
    moveTo(next);
  };

  const reschedule = async (entry: DateEntry, day: string): Promise<void> => {
    if (day === entry.day || !canWrite()) return;
    const to = movedTime(entry.time, day);
    if (to === null) return;
    const r = await setEntryTime(entry, entry.time, to, names);
    report?.(r);
    if (r !== "ok") return;
    showToast(t("calendar.moved", "Moved to {day}", { day: formatDayLong(day, lang, ctx) }), {
      label: t("toast.undo", "Undo"),
      run: () => {
        if (canWrite()) void setEntryTime(entry, to, entry.time, names).then((u) => report?.(u));
      },
    });
  };
  const onDrop = (day: string, e: DragEvent): void => {
    setDropDay(null);
    const key = e.dataTransfer?.getData(DRAG_TYPE);
    if (!key) return;
    e.preventDefault();
    const entry = entries.find((x) => x.key === key);
    if (entry) void reschedule(entry, day);
  };

  return (
    <div data-testid="calendar-view" class="cal">
      <div class="views-filters cal-bar">
        <button
          type="button"
          data-testid="cal-prev"
          aria-label={
            mode === "week"
              ? t("calendar.prevWeek", "Previous week")
              : t("calendar.prev", "Previous month")
          }
          onClick={() => step(-1)}
        >
          ‹
        </button>
        <strong class="cal-month" data-testid="cal-month" aria-live="polite">
          {monthLabel}
        </strong>
        <button
          type="button"
          data-testid="cal-next"
          aria-label={
            mode === "week" ? t("calendar.nextWeek", "Next week") : t("calendar.next", "Next month")
          }
          onClick={() => step(1)}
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
        <span role="group" class="cal-modes" aria-label={t("calendar.mode", "Calendar view")}>
          <button
            type="button"
            data-testid="cal-mode-month"
            aria-pressed={mode === "month"}
            onClick={() => setMode("month")}
          >
            {t("calendar.month", "Month")}
          </button>
          <button
            type="button"
            data-testid="cal-mode-week"
            aria-pressed={mode === "week"}
            onClick={() => setMode("week")}
          >
            {t("calendar.week", "Week")}
          </button>
        </span>
        <HideDone />
        {pending && notes.length === 0 && (
          <span class="views-empty">{t("views.loading", "Reading notes...")}</span>
        )}
      </div>
      <div class="cal-layout">
        <div
          class="cal-grid"
          role="grid"
          aria-label={monthLabel}
          data-mode={mode}
          ref={gridRef}
          onKeyDown={onGridKey}
        >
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
                    data-drop={d === dropDay ? "true" : undefined}
                    onDragOver={(e) => {
                      if (!e.dataTransfer?.types.includes(DRAG_TYPE)) return;
                      e.preventDefault();
                      if (dropDay !== d) setDropDay(d);
                    }}
                    onDragLeave={() => setDropDay((cur) => (cur === d ? null : cur))}
                    onDrop={(e) => onDrop(d, e)}
                  >
                    <button
                      type="button"
                      class="cal-daynum"
                      data-testid="cal-pick"
                      aria-label={formatDayLong(d, lang, ctx)}
                      aria-pressed={d === picked}
                      tabIndex={d === picked ? 0 : -1}
                      onClick={() => setPicked(d)}
                    >
                      {Number(d.slice(8))}
                    </button>
                    {(mode === "week" ? list : list.slice(0, CELL_ITEMS)).map((e) => (
                      <button
                        type="button"
                        key={e.key}
                        class="cal-item"
                        data-testid="cal-item"
                        data-overdue={e.overdue ? "true" : undefined}
                        data-done={e.status === "done" ? "true" : undefined}
                        data-which={e.which}
                        draggable={canWrite()}
                        onDragStart={(ev) => {
                          ev.dataTransfer?.setData(DRAG_TYPE, e.key);
                          if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "move";
                        }}
                        title={entryLabel(e)}
                        onClick={() => goToEntry(e)}
                      >
                        <DateSign which={e.which} /> {entryLabel(e)}
                      </button>
                    ))}
                    {mode === "month" && list.length > CELL_ITEMS && (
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
