// Pure, DOM-free keymap logic: shortcut specs, matching, display, composition guard, reserved chords.
// Specs are strings like "Mod+Shift+/", "Alt+G", "?", "PageDown". `Mod` = Cmd on Mac, Ctrl elsewhere.
// Matching is by `event.key` first; `event.code` is used for Alt combos (macOS Option types symbols),
// for digits, and when an IME reports Process/Unidentified or a non-Latin character.

export interface KeyLike {
  key: string;
  code: string;
  altKey: boolean;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
  getModifierState?(key: string): boolean;
}

export interface ParsedShortcut {
  mod: boolean;
  ctrl: boolean; // explicit Ctrl on every platform (not Mod)
  alt: boolean;
  shift: boolean;
  key: string; // lower-case, e.g. "s", "=", "pagedown", "?"
}

const MOD_TOKENS = new Set(["mod", "ctrl", "alt", "shift"]);

export function parseShortcut(spec: string): ParsedShortcut {
  const out: ParsedShortcut = { mod: false, ctrl: false, alt: false, shift: false, key: "" };
  let rest = spec.trim();
  for (;;) {
    const i = rest.indexOf("+");
    if (i <= 0 || i === rest.length - 1) break; // "Mod++" keeps "+" as the key
    const tok = rest.slice(0, i).toLowerCase();
    if (!MOD_TOKENS.has(tok)) break;
    out[tok as "mod" | "ctrl" | "alt" | "shift"] = true;
    rest = rest.slice(i + 1);
  }
  out.key = rest.toLowerCase();
  return out;
}

const CODE_NAMES: Record<string, string> = {
  Slash: "/",
  Backslash: "\\",
  Equal: "=",
  Minus: "-",
  Comma: ",",
  Period: ".",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
  BracketLeft: "[",
  BracketRight: "]",
  Space: " ",
};

function codeToName(code: string): string {
  let m = /^Key([A-Z])$/.exec(code);
  if (m) return m[1]!.toLowerCase();
  m = /^(?:Digit|Numpad)(\d)$/.exec(code);
  if (m) return m[1]!;
  if (code === "NumpadAdd") return "=";
  if (code === "NumpadSubtract") return "-";
  return (CODE_NAMES[code] ?? code).toLowerCase();
}

/** Normalized lower-case key name of an event (see file header for the key/code rules). */
export function keyName(e: Pick<KeyLike, "key" | "code" | "altKey">): string {
  if (e.altKey) return codeToName(e.code);
  const k = e.key;
  if (k === "Process" || k === "Unidentified" || k === "Dead") return codeToName(e.code);
  if (k.length === 1) {
    if (/^[ -ɏ]$/.test(k)) return k.toLowerCase();
    return codeToName(e.code); // hangul or other non-Latin character from an IME
  }
  return k.toLowerCase();
}

/** Single printable symbol that may need Shift on some layouts ("?", "+", "="): Shift is not enforced. */
const isPunctuation = (key: string): boolean => key.length === 1 && !/[a-z0-9]/.test(key);

function keyMatches(e: KeyLike, key: string): boolean {
  if (/^\d$/.test(key)) return e.code === `Digit${key}` || e.code === `Numpad${key}`;
  const name = keyName(e);
  if (key === "=") return name === "=" || name === "+";
  if (key === "-") return name === "-" || name === "_";
  return name === key;
}

export function matchShortcut(e: KeyLike, spec: string, mac: boolean): boolean {
  const p = parseShortcut(spec);
  const wantMeta = p.mod && mac;
  const wantCtrl = p.ctrl || (p.mod && !mac);
  if (e.metaKey !== wantMeta || e.ctrlKey !== wantCtrl || e.altKey !== p.alt) return false;
  if (!isPunctuation(p.key) && e.shiftKey !== p.shift) return false;
  if (isPunctuation(p.key) && p.shift && !e.shiftKey) return false;
  return keyMatches(e, p.key);
}

const KEY_LABELS: Record<string, string> = {
  arrowup: "Up",
  arrowdown: "Down",
  arrowleft: "Left",
  arrowright: "Right",
  pageup: "PageUp",
  pagedown: "PageDown",
  escape: "Esc",
};

/** Display string: Cmd/Option on Mac, Ctrl/Alt elsewhere. "A, B" alternatives are formatted one by one. */
export function formatShortcut(spec: string, mac: boolean): string {
  const p = parseShortcut(spec);
  const parts: string[] = [];
  if (p.ctrl || (p.mod && !mac)) parts.push("Ctrl");
  if (p.alt) parts.push(mac ? "Option" : "Alt");
  if (p.shift) parts.push("Shift");
  if (p.mod && mac) parts.push("Cmd");
  const k = p.key;
  parts.push(
    KEY_LABELS[k] ?? (k.length === 1 ? k.toUpperCase() : k.charAt(0).toUpperCase() + k.slice(1)),
  );
  return parts.join("+");
}

// ---- composition guard ---------------------------------------------------------------------------

export interface CompositionTracker {
  start(): void;
  end(): void;
  readonly composing: boolean;
  /** True when a key event belongs to an IME composition and must not trigger any shortcut. */
  shouldIgnore(e: Pick<KeyLike, "isComposing" | "keyCode">): boolean;
}

/**
 * Tracks compositionstart/compositionend and also trusts the event itself: `isComposing`, and keyCode 229
 * (Safari fires the committing keydown after compositionend with isComposing=false but keyCode 229).
 */
export function createCompositionTracker(): CompositionTracker {
  let composing = false;
  return {
    start() {
      composing = true;
    },
    end() {
      composing = false;
    },
    get composing() {
      return composing;
    },
    shouldIgnore(e) {
      return composing || e.isComposing === true || e.keyCode === 229;
    },
  };
}

// ---- dispatch -------------------------------------------------------------------------------------

export interface KeyBinding {
  id: string;
  specs: readonly string[];
  /** Handled in the capture phase and allowed in text fields and dialogs (UI zoom). */
  capture?: boolean;
}

export interface DispatchContext {
  mac: boolean;
  phase: "capture" | "bubble";
  /** Target is a text field / contenteditable. */
  editable: boolean;
  /** A modal dialog is open. */
  dialogOpen: boolean;
  composition: Pick<CompositionTracker, "shouldIgnore">;
}

/** The binding an event triggers, or null. Never matches while composing. */
export function resolveBinding(
  e: KeyLike,
  bindings: readonly KeyBinding[],
  ctx: DispatchContext,
): KeyBinding | null {
  if (ctx.composition.shouldIgnore(e)) return null;
  // AltGr arrives as Ctrl+Alt on Windows and types a character on many layouts: never a shortcut.
  if (e.ctrlKey && e.altKey && e.getModifierState?.("AltGraph") === true) return null;
  const hasModifier = e.ctrlKey || e.metaKey || e.altKey;
  for (const b of bindings) {
    if (ctx.phase === "capture" ? !b.capture : b.capture) continue;
    if (!b.capture && ctx.dialogOpen) continue;
    if (!b.capture && ctx.editable && !hasModifier) continue; // bare keys never fire while typing
    if (b.specs.some((s) => matchShortcut(e, s, ctx.mac))) return b;
  }
  return null;
}

/**
 * A Ctrl/Cmd capture binding (Save, UI zoom) pressed while an IME composition is open, which `resolveBinding`
 * ignores. The caller blocks the browser's default for it (the "save page" dialog) and runs the command once the
 * composition is committed, never in the middle of it. Bare keys are never claimed here: they are typing.
 */
export function resolveDeferredBinding(
  e: KeyLike,
  bindings: readonly KeyBinding[],
  ctx: DispatchContext,
): KeyBinding | null {
  if (ctx.phase !== "capture" || !ctx.composition.shouldIgnore(e)) return null;
  if (!e.ctrlKey && !e.metaKey) return null;
  for (const b of bindings)
    if (b.capture && b.specs.some((s) => matchShortcut(e, s, ctx.mac))) return b;
  return null;
}

// ---- reserved chords ------------------------------------------------------------------------------

/** Chords the app must not bind: browser/OS/IME owned, or reserved for other features. */
export const RESERVED_CHORDS: readonly string[] = [
  "Ctrl+PageUp", // browser tab switch
  "Ctrl+PageDown",
  "Ctrl+Shift+Q", // logout on ChromeOS/macOS
  "Ctrl+Shift+C", // devtools
  "Ctrl+Shift+K", // Firefox web console (Windows/Linux), Edge duplicate tab
  "Ctrl+G", // find next
  "Alt+ArrowUp", // editor keymap
  "Alt+ArrowDown",
  // Mod+N is not listed: New note binds it only in an installed app window, where the browser leaves it to the page.
  // In a browser tab it uses Alt+N (Ctrl+Option+N on a Mac), so those two are taken by New note.
  "Mod+T",
  "Mod+W",
  "Mod+Q",
  "Ctrl+Space", // input-source switch
  "Mod+Space",
  "Shift+Space", // IME toggle in many setups
  "Mod+P", // print
  "Mod+Shift+F", // quick open
  "Mod+Alt+P", // window finder
  "Mod+Shift+P", // command palette
  "Mod+K", // command palette outside the editor, Insert link inside it
  ...Array.from({ length: 9 }, (_, i) => `Mod+${i + 1}`), // browser tabs
  ...Array.from({ length: 9 }, (_, i) => `Ctrl+Shift+${i + 1}`), // note labels
  ...Array.from({ length: 9 }, (_, i) => `Mod+Shift+${i + 1}`),
];

const specKey = (s: string, mac: boolean): string => {
  const p = parseShortcut(s);
  return [
    p.mod ? (mac ? "meta" : "ctrl") : "",
    p.ctrl ? "ctrl" : "",
    p.alt ? "alt" : "",
    p.shift ? "shift" : "",
    p.key,
  ].join("|");
};

export function isReservedChord(spec: string, mac: boolean): boolean {
  const k = specKey(spec, mac);
  return RESERVED_CHORDS.some((r) => specKey(r, mac) === k);
}

// ---- UI zoom ---------------------------------------------------------------------------------------

import { UI_SCALES } from "@postapad/core";

/** Next listed size above (dir 1) or below (dir -1) `cur`; `cur` itself at either end. */
export function stepScale(cur: number, dir: 1 | -1): number {
  if (dir > 0) return UI_SCALES.find((s) => s > cur + 1e-6) ?? cur;
  return [...UI_SCALES].reverse().find((s) => s < cur - 1e-6) ?? cur;
}
