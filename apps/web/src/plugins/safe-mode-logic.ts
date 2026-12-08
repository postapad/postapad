// The pure decisions of safe mode (no DOM, no storage): what to do at startup and the address of a restart.
import { SAFE_MODE_QUERY, safeModeTrigger, shouldOfferSafeMode } from "@postapad/plugin-api";

export type BootDecision = "safe" | "offer" | "load";

/** What to do about plugins at this start. Pure. */
export function decideBoot(input: { search: string; counter: string | null }): BootDecision {
  if (safeModeTrigger({ search: input.search })) return "safe";
  if (shouldOfferSafeMode(input.counter)) return "offer";
  return "load";
}

/** The address of this page with safe mode on or off (every other part of the address is kept). */
export function safeModeUrl(href: string, on: boolean): string {
  const url = new URL(href);
  if (on) url.searchParams.set(SAFE_MODE_QUERY, "1");
  else url.searchParams.delete(SAFE_MODE_QUERY);
  return url.toString();
}
