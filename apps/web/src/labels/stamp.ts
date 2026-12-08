// The time to write next to a checkbox or label when it is checked or resolved (docs/FORMAT.md 6.4):
// the current local date-time while the "Record resolve time" setting is on, else null (state only).
import { formatDateTime } from "@postapad/core";
import { getSettings } from "../settings/store";

export function stampNow(): string | null {
  return getSettings().resolveStamps ? formatDateTime(new Date()) : null;
}

/**
 * When a task is checked now, whatever the stamp setting: the base of a `when done` recurrence (docs/FORMAT.md 6.8),
 * which is never written as a stamp by itself.
 */
export function doneNow(): string {
  return formatDateTime(new Date());
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A stamp time for display: date and time in the UI language and the device's time zone; a stamp without a time of
 * day shows the date only. The note keeps the text as written.
 */
export function formatStamp(at: string, lang: string): string {
  const dateOnly = DATE_ONLY.test(at);
  const when = dateOnly ? new Date(`${at}T00:00:00`) : new Date(at);
  if (Number.isNaN(when.getTime())) return at;
  return new Intl.DateTimeFormat(lang, {
    dateStyle: "medium",
    ...(dateOnly ? {} : { timeStyle: "short" }),
  }).format(when);
}
