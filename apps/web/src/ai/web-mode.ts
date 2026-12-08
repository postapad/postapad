// The web search a run may use here and now: the settings' choice (`resolveWebMode`), narrowed to what this page can
// actually reach. The search server is admitted once at startup (the connect lock on the web, the origins declared to
// main on the desktop), and a desktop shell older than `WEB_SEARCH_ORIGIN_SHELL_API` may have left it out entirely.
// We feature-detect that by asking whether the origin was admitted, never by comparing version numbers here.
import {
  resolveWebMode,
  webSearchOrigins,
  type AiProviderKind,
  type AiSettings,
  type WebMode,
} from "@postapad/core";
import { needsReloadFor } from "../net/connect-lock";
import { getPlatform } from "../platform";
import { isAgyEnabled } from "./agy-state";
import { desktopNeedsReloadFor } from "./desktop-transport";

/** True when this page can reach the configured search server without a reload. */
export function webEndpointReachable(ai: AiSettings): boolean {
  const desktop = getPlatform().kind === "desktop";
  const origin = webSearchOrigins(ai, desktop ? "desktop" : "web")[0];
  if (origin === undefined) return false;
  return !(desktop ? desktopNeedsReloadFor(origin) : needsReloadFor(origin));
}

/** How a run with this provider kind may search the web from this page, or null (off, or not reachable now). */
export function usableWebMode(ai: AiSettings, kind: AiProviderKind): WebMode | null {
  const mode = resolveWebMode(ai, kind, getPlatform().kind, isAgyEnabled());
  if (mode === "endpoint" && !webEndpointReachable(ai)) return null;
  return mode;
}
