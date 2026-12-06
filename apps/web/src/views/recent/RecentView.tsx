// The Recent changes view: notes by the day they were last changed. Rows come from the note index only (no note
// text is read). The list follows the notes store, so an edit moves its note to the top at once.
import { useState } from "preact/hooks";
import { addDays, todayOf } from "@postapad/core";
import { t, useLang } from "../../i18n";
import { formatDayLong } from "../../dates/format";
import { requestHistory } from "../../revisions/request";
import { allEntries, canWrite, openNote, restoreNote } from "../../notes/store";
import { useNotes } from "../../notes/useNotes";
import { closeViews } from "../store";
import { buildRecent, type RecentRow } from "./model";
import "./recent.css";

const PAGE = 200;

function timeOfDay(ms: number, lang: string): string {
  return new Intl.DateTimeFormat(lang, { hour: "numeric", minute: "2-digit" }).format(new Date(ms));
}

export function RecentView() {
  const lang = useLang();
  useNotes();
  const [showArchived, setShowArchived] = useState(false);
  const [showTrash, setShowTrash] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const ctx = { now: Date.now() };
  const today = todayOf(ctx);
  const yesterday = addDays(today, -1);
  const { days, total } = buildRecent(
    allEntries(),
    { showArchived, showTrash, limit },
    {
      zone: undefined,
    },
  );
  const shown = days.reduce((n, d) => n + d.rows.length, 0);

  const dayLabel = (day: string): string =>
    day === today
      ? t("recent.today", "Today")
      : day === yesterday
        ? t("recent.yesterday", "Yesterday")
        : formatDayLong(day, lang, ctx);

  const open = (row: RecentRow): void => {
    void openNote(row.id);
    closeViews();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const k = e.key;
    if (k !== "ArrowDown" && k !== "ArrowUp" && k !== "Home" && k !== "End") return;
    const buttons = [
      ...(e.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>(".recent-open"),
    ];
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    e.preventDefault();
    const next =
      k === "Home" ? 0 : k === "End" ? buttons.length - 1 : i + (k === "ArrowDown" ? 1 : -1);
    buttons[Math.min(Math.max(next, 0), buttons.length - 1)]?.focus();
  };

  return (
    <div data-testid="recent-view" onKeyDown={onKeyDown}>
      <div class="views-filters">
        <label class="views-hide">
          <input
            type="checkbox"
            data-testid="recent-archived"
            checked={showArchived}
            onChange={(e) => setShowArchived(e.currentTarget.checked)}
          />{" "}
          {t("recent.showArchived", "Show archived")}
        </label>
        <label class="views-hide">
          <input
            type="checkbox"
            data-testid="recent-trash"
            checked={showTrash}
            onChange={(e) => setShowTrash(e.currentTarget.checked)}
          />{" "}
          {t("recent.showTrash", "Show trash")}
        </label>
      </div>
      {days.length === 0 && (
        <p class="views-empty" data-testid="recent-empty">
          {t("recent.empty", "No notes yet.")}
        </p>
      )}
      {days.map((d) => (
        <section class="views-group" key={d.day} data-testid="recent-day" data-day={d.day}>
          <h3 class="views-group-title">
            {dayLabel(d.day)} <span class="views-count">{d.rows.length}</span>
          </h3>
          <ul class="views-list">
            {d.rows.map((row) => (
              <li
                class="recent-row"
                key={row.id}
                data-testid="recent-row"
                data-trashed={row.trashed || undefined}
              >
                <button
                  type="button"
                  class="recent-open"
                  data-testid="recent-open"
                  disabled={row.trashed}
                  onClick={() => open(row)}
                >
                  <span class="recent-title">
                    {row.untitled ? t("sidebar.untitled", "Untitled") : row.title}
                  </span>
                  {row.isNew && (
                    <span class="recent-badge" data-testid="recent-new">
                      {t("recent.new", "new")}
                    </span>
                  )}
                  {row.trashed && (
                    <span class="recent-badge" data-testid="recent-trashed">
                      {t("recent.trashed", "in trash")}
                    </span>
                  )}
                  {row.group !== "" && <span class="recent-group">{row.group}</span>}
                  <span class="recent-time">{timeOfDay(row.time, lang)}</span>
                </button>
                {row.trashed ? (
                  canWrite() && (
                    <button
                      type="button"
                      class="recent-action"
                      data-testid="recent-restore"
                      onClick={() => void restoreNote(row.id)}
                    >
                      {t("recent.restore", "Restore")}
                    </button>
                  )
                ) : (
                  <button
                    type="button"
                    class="recent-action"
                    data-testid="recent-history"
                    onClick={(e) => requestHistory({ id: row.id, opener: e.currentTarget })}
                  >
                    {t("recent.history", "History")}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {shown < total && (
        <button
          type="button"
          class="view-tab"
          data-testid="recent-more"
          onClick={() => setLimit((n) => n + PAGE)}
        >
          {t("recent.more", "Show more ({n} left)", { n: total - shown })}
        </button>
      )}
    </div>
  );
}
