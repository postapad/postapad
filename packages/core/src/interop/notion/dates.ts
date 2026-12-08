// Notion date strings in database exports (docs/IMPORT-EXPORT.md, Notion dates). Pure.
import { formatDateTime } from "../../format/datetime";

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const DATE = /^([A-Za-z]+) (\d{1,2}), (\d{4})(?: (\d{1,2}):(\d{2}) (AM|PM))?$/;

/** `Month D, YYYY` with an optional ` H:MM AM|PM`: `YYYY-MM-DD` or a date-time at `offsetMinutes`; `null` when it is not one. */
export function parseNotionDate(text: string, offsetMinutes: number): string | null {
  const m = DATE.exec(text);
  if (m === null) return null;
  const month = MONTHS.indexOf(m[1] ?? "");
  const day = Number(m[2]);
  const year = Number(m[3]);
  if (month < 0 || year < 1000) return null;
  const check = new Date(Date.UTC(2000, month, day));
  check.setUTCFullYear(year);
  if (check.getUTCMonth() !== month || check.getUTCDate() !== day) return null;
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  const date = `${p(year, 4)}-${p(month + 1)}-${p(day)}`;
  if (m[4] === undefined) return date;
  const h12 = Number(m[4]);
  const min = Number(m[5]);
  if (h12 < 1 || h12 > 12 || min > 59) return null;
  const hour = (h12 % 12) + (m[6] === "PM" ? 12 : 0);
  const utc = Date.UTC(year, month, day, hour, min) - offsetMinutes * 60000;
  return formatDateTime(utc, offsetMinutes);
}

/** One date or a range joined by ` → `: one or two converted dates, `null` when any part is not a Notion date. */
export function parseNotionDateValue(text: string, offsetMinutes: number): string[] | null {
  const parts = text.split(" → ");
  if (parts.length > 2) return null;
  const out: string[] = [];
  for (const part of parts) {
    const d = parseNotionDate(part.trim(), offsetMinutes);
    if (d === null) return null;
    out.push(d);
  }
  return out;
}
