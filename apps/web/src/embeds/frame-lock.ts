// Keeps embeds blocked by the browser itself while the setting is off. The static CSP (csp.ts) lists the embed
// player origins in frame-src because a static host cannot change its policy per user. While embeds are off,
// a second policy `frame-src 'none'` is added at startup; a document enforces every policy it has, so no frame
// can load, whatever the app code does. A policy cannot be removed again: turning embeds on in a session that
// started with them off needs a reload (the UI says so). Turning them off adds the lock at once.
import { safeModeTrigger, type SafeModeInput } from "@postapad/plugin-api";
import { CSP_PLUGINS_OFF, NET_FRAME_FILE, framesOffPolicy, framesPluginsPolicy } from "../../csp";
import { getSettings, subscribeSettings } from "../settings/store";

let locked = false;
let pluginFramesLocked = false;
let pluginsOff = false;
// Whether this document may run plugins, so their net frame (csp.ts NET_FRAME_FILE) stays loadable under the locks.
let netFrameAllowed = false;
const listeners = new Set<() => void>();

function netFrameUrl(): string | null {
  return netFrameAllowed ? `${location.origin}${import.meta.env.BASE_URL}${NET_FRAME_FILE}` : null;
}

function addPolicy(content: string, name: string): void {
  const meta = document.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = content;
  meta.dataset.postapad = name;
  document.head.append(meta);
}

/** Adds the frames-off policy to this document (once; it stays until the page unloads). */
export function lockFrames(): void {
  if (locked || typeof document === "undefined") return;
  addPolicy(framesOffPolicy(netFrameUrl()), "frames-off");
  locked = true;
  listeners.forEach((fn) => fn());
}

/**
 * Called before the first plugin frame is created. A plugin may navigate its own frame; the frame's parent policy
 * decides where to. With embeds off the frames-off policy already refuses every URL. With embeds on, a policy without
 * 'self' is added, so no app page can load into a plugin frame (the plugin frame itself is a srcdoc document, which
 * frame-src does not govern). Embed origins stay reachable in that case (see docs/PLUGINS.md section 7).
 */
export function lockFramesForPlugins(): void {
  if (pluginFramesLocked || typeof document === "undefined") return;
  pluginFramesLocked = true;
  if (!locked) addPolicy(framesPluginsPolicy(netFrameUrl()), "frames-plugins");
}

/** Takes the plugin sources out of the policy for good (safe mode): no plugin frame can boot in this document. */
export function lockPlugins(): void {
  if (pluginsOff || typeof document === "undefined") return;
  addPolicy(CSP_PLUGINS_OFF, "plugins-off");
  pluginsOff = true;
}

/** No plugin may start in this document (safe mode, or a window that never runs plugins). */
export const pluginsLocked = (): boolean => pluginsOff;

/**
 * Call at startup, before anything can create a plugin frame: in safe mode (`?safe-mode`, the menu or the desktop
 * flag, docs/PLUGINS.md section 9) the plugin sources leave the policy. Returns whether safe mode is on.
 */
export function startPluginLock(input: SafeModeInput): boolean {
  const safe = safeModeTrigger(input) !== null;
  if (safe) lockPlugins();
  return safe;
}

/** The frames-off policy is active: no embed can load until the page reloads. */
export const framesLocked = (): boolean => locked;

export function subscribeFrameLock(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * Call at startup, before anything can create a frame, and after startPluginLock: `pluginsMayRun` is false in safe
 * mode, the demo and windows that run no plugins, which get no net frame path in frame-src.
 */
export function startFrameLock(pluginsMayRun = false): void {
  netFrameAllowed = pluginsMayRun;
  if (!getSettings().embeds) lockFrames();
  subscribeSettings((s) => {
    if (!s.embeds) lockFrames();
  });
}
