// The calendar's own button in the app bar (next to the board button): it opens the calendar overlay.
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../../i18n";
import { Icon } from "../../icons/Icon";
import { getOpenView, openView, subscribeViews } from "../store";
import "./calendar.css";

export function CalendarButton() {
  useLang();
  const [, set] = useState(0);
  useEffect(() => subscribeViews(() => set((n) => n + 1)), []);
  const label = t("cmd.view.calendar", "Show the calendar");
  const open = getOpenView() === "calendar";
  return (
    <button
      type="button"
      class="btn btn--ghost btn--sm calendar-toggle"
      data-testid="calendar-toggle"
      aria-pressed={open}
      aria-label={label}
      title={label}
      onClick={() => openView(open ? null : "calendar")}
    >
      <Icon name="calendar" size="sm" />
    </button>
  );
}
