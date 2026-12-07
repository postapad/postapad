import { DESKTOP_GLOBAL, MIN_SHELL } from "@postapad/core";
import { createDesktopPlatform } from "./desktop";
import type { DesktopApi, PlatformBridge } from "./types";
import { webPlatform } from "./web";

export type { DesktopAi, DesktopApi, PlatformBridge, PlatformKind } from "./types";

/**
 * The desktop shell's API when `scope` carries one this build understands; otherwise null. Any shell at or above
 * MIN_SHELL is accepted (a downloaded web layer may run on an older shell); newer members are feature-detected.
 */
export function detectDesktop(scope: object): DesktopApi | null {
  const api = (scope as Record<string, unknown>)[DESKTOP_GLOBAL] as Partial<DesktopApi> | undefined;
  if (!api || typeof api !== "object") return null;
  if (typeof api.shellApi !== "number" || api.shellApi < MIN_SHELL) return null;
  if (!api.backend || !api.vault) return null;
  return api as DesktopApi;
}

/** Picks the bridge for a global scope: the desktop one when the shell exposed its API, else the browser one. */
export function selectPlatform(scope: object): PlatformBridge {
  const api = detectDesktop(scope);
  return api ? createDesktopPlatform(api) : webPlatform;
}

let current: PlatformBridge | null = null;

/** The bridge of this page, chosen once. */
export function getPlatform(): PlatformBridge {
  current ??= selectPlatform(globalThis);
  return current;
}

/** Test hook: forget the chosen bridge. */
export function resetPlatformForTests(): void {
  current = null;
}
