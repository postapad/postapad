// Features that need a desktop shell newer than the web layer's oldest supported one (MIN_SHELL). The web app hides
// them on an older shell instead of raising MIN_SHELL: a downloaded web layer may run on an older shell.
import { CAMERA_SHELL_API, RELAY_SHELL_API } from "@postapad/core";
import { getPlatform } from "./index";

/** Browsers always qualify; an older desktop shell blocks relay WebSockets (CSP header and network filter). */
export function shellAllowsRelay(shellApi: number | null = currentShellApi()): boolean {
  return shellApi === null || shellApi >= RELAY_SHELL_API;
}

/** Browsers always qualify; an older desktop shell denies the camera permission. */
export function shellAllowsCamera(shellApi: number | null = currentShellApi()): boolean {
  return shellApi === null || shellApi >= CAMERA_SHELL_API;
}

function currentShellApi(): number | null {
  return getPlatform().desktop?.shellApi ?? null;
}
