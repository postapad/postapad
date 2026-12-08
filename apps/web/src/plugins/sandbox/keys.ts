// Shortcuts a plugin forwards (`keys.forward`) run through the app's normal shortcut layer: the key is replayed as a
// keydown on the plugin's frame element, so it bubbles to the window listeners of commands/listener.ts exactly like a
// key pressed on a non-editable element (the frame). The browser's own default actions do not run for it.
//
// A forwarded key stands for a key the user pressed inside that plugin's frame. So it is replayed only while that
// frame really has the keyboard: it is the document's active element and the window has focus. A hidden background
// frame can never have focus, and a frame the user is not typing in is ignored, so a plugin cannot drive app
// shortcuts on its own. Commands that change note text or accept suggestions are also marked `noForward` in the
// registry, so even a focused plugin cannot reach them (the shortcut layer checks `isForwardedKeyEvent`).
import type { ForwardedKey } from "@postapad/plugin-api";

const forwarded = new WeakSet<Event>();

/** True for a key event this module replayed on behalf of a plugin frame (it is not a key the user typed in the app). */
export function isForwardedKeyEvent(e: Event): boolean {
  return forwarded.has(e);
}

/** Whether the frame is the one the user is typing in right now. */
export function frameHasKeyboard(frame: HTMLElement): boolean {
  if (!frame.isConnected || frame.hidden) return false;
  if (frame.ownerDocument.activeElement !== frame) return false;
  return frame.ownerDocument.hasFocus();
}

/** Replays the key on the frame; returns false when it was dropped because the frame does not have the keyboard. */
export function dispatchForwardedKey(frame: HTMLElement, key: ForwardedKey): boolean {
  if (!frameHasKeyboard(frame)) return false;
  const ev = new KeyboardEvent("keydown", {
    key: key.key,
    code: key.code,
    ctrlKey: key.ctrlKey,
    altKey: key.altKey,
    shiftKey: key.shiftKey,
    metaKey: key.metaKey,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  forwarded.add(ev);
  frame.dispatchEvent(ev);
  return true;
}
