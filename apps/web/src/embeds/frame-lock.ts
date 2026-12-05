// Keeps embeds blocked by the browser itself while the setting is off. The static CSP (csp.ts) lists the embed
// player origins in frame-src because a static host cannot change its policy per user. While embeds are off,
// a second policy `frame-src 'none'` is added at startup; a document enforces every policy it has, so no frame
// can load, whatever the app code does. A policy cannot be removed again: turning embeds on in a session that
// started with them off needs a reload (the UI says so). Turning them off adds the lock at once.
import { CSP_FRAMES_OFF } from "../../csp";
import { getSettings, subscribeSettings } from "../settings/store";

let locked = false;
const listeners = new Set<() => void>();

/** Adds the frames-off policy to this document (once; it stays until the page unloads). */
export function lockFrames(): void {
  if (locked || typeof document === "undefined") return;
  const meta = document.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = CSP_FRAMES_OFF;
  meta.dataset.postapad = "frames-off";
  document.head.append(meta);
  locked = true;
  listeners.forEach((fn) => fn());
}

/** The frames-off policy is active: no embed can load until the page reloads. */
export const framesLocked = (): boolean => locked;

export function subscribeFrameLock(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Call first thing at startup, before anything can create a frame. */
export function startFrameLock(): void {
  if (!getSettings().embeds) lockFrames();
  subscribeSettings((s) => {
    if (!s.embeds) lockFrames();
  });
}
