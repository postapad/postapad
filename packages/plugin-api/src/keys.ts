// Which keydowns a plugin forwards to the host (`keys.forward`, docs/PLUGINS.md section 5.6). Pure: takes the fields
// of a KeyboardEvent, so the SDK and the host apply the same rule.

import type { ForwardedKey } from "./rpc";

/** The KeyboardEvent fields the rule reads. */
export interface KeyEventLike {
  key: string;
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  /** True while an IME composition is open (Korean, Japanese, Chinese input). */
  isComposing?: boolean;
  /** 229 is the IME "process" key on browsers that do not set isComposing on the first keydown. */
  keyCode?: number;
}

const MODIFIER_KEYS = new Set([
  "Control",
  "Alt",
  "AltGraph",
  "Meta",
  "Shift",
  "OS",
  "Hyper",
  "Super",
  "CapsLock",
  "Fn",
  "FnLock",
]);

/** A key that only changes other keys (pressed alone it is not a shortcut). */
export function isModifierKey(key: string): boolean {
  return MODIFIER_KEYS.has(key);
}

/**
 * The `keys.forward` data for a keydown the plugin did not handle, or null when it must stay in the frame: plain
 * typing, a bare modifier, or anything typed while an IME composition is open (Korean input must never trigger a
 * shortcut half-way through a syllable). Shortcuts are a key with Ctrl, Alt or Meta, Escape, or F1-F12.
 */
export function keyToForward(e: KeyEventLike): ForwardedKey | null {
  if (e.isComposing || e.keyCode === 229 || e.key === "Process" || e.key === "Dead") return null;
  if (!e.key || e.key.length > 32 || e.code.length > 32 || isModifierKey(e.key)) return null;
  const shortcut =
    e.ctrlKey || e.altKey || e.metaKey || e.key === "Escape" || /^F([1-9]|1[0-2])$/.test(e.key);
  if (!shortcut) return null;
  return {
    key: e.key,
    code: e.code,
    ctrlKey: e.ctrlKey,
    altKey: e.altKey,
    shiftKey: e.shiftKey,
    metaKey: e.metaKey,
  };
}
