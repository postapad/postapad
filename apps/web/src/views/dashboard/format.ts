// Relative "updated" text: minutes and hours today, then calendar days (Intl, numeric "auto"), then the date.
import { daysAgo } from "@postapad/core";

export function relativeTime(ms: number, lang: string, now: number = Date.now()): string {
  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: "auto" });
  const diff = Math.max(0, now - ms);
  if (diff < 60_000) return rtf.format(0, "second");
  if (diff < 3_600_000) return rtf.format(-Math.floor(diff / 60_000), "minute");
  const days = daysAgo(ms, { now });
  if (days <= 0) return rtf.format(-Math.floor(diff / 3_600_000), "hour");
  if (days < 30) return rtf.format(-days, "day");
  return new Date(ms).toLocaleDateString(lang, { year: "numeric", month: "short", day: "numeric" });
}

export const fullDateTime = (ms: number, lang: string): string =>
  new Date(ms).toLocaleString(lang, { dateStyle: "medium", timeStyle: "short" });
