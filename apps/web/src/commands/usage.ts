// Per-command usage counts in their own `postapad:`-prefixed key (kept out of the settings object).
import { optionalGlobal } from "../optional-env";
import { parseUsage, recordUse, USAGE_KEY, type UsageMap } from "./palette";

export function readUsage(): UsageMap {
  try {
    return parseUsage(optionalGlobal.localStorage?.getItem(USAGE_KEY));
  } catch {
    return {};
  }
}

export function noteCommandUse(id: string): void {
  try {
    optionalGlobal.localStorage?.setItem(
      USAGE_KEY,
      JSON.stringify(recordUse(readUsage(), id, Date.now())),
    );
  } catch {
    /* storage full or unavailable: counts are a convenience only */
  }
}
