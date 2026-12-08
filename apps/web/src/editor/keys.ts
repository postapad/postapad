// Editor key decisions, pure and DOM-free (unit-tested). The DOM handler lives in typing-keys.ts.
//
// Default chords (Mac: Cmd instead of Ctrl). Bullet / numbered / checklist / heading have NO default chord:
// Ctrl+Shift+1..9 belong to note labels, so the usual Mod+Shift+7/8/9 list chords would clash. Typing "- ",
// "1. ", "- [ ] " or "## " works, and the toolbar, Format menu and command palette run them.
import { matchShortcut, type KeyLike } from "../commands/keymap";
import type { FormatKind } from "./formatting";

export const FORMAT_SHORTCUTS: Readonly<Partial<Record<FormatKind, string>>> = {
  bold: "Mod+B",
  italic: "Mod+I",
  code: "Mod+E",
  strike: "Mod+Shift+X",
  quote: "Mod+Shift+.",
  check: "Mod+Enter",
  // Mod+K in the editor always inserts or edits a link (the editor's capture handler takes the key first). The
  // command palette is Mod+Shift+P everywhere, and Mod+K outside the editor.
  link: "Mod+K",
};

/** Spaces per indent level for Tab / Shift+Tab (0 would let Tab move focus). */
export const TAB_SIZE = 2;

function matches(e: KeyLike, spec: string, mac: boolean): boolean {
  // Period by physical key: Shift turns "." into ">" (or something else) depending on the layout.
  if (spec.endsWith("+.")) {
    const wantMeta = mac;
    return (
      e.code === "Period" &&
      e.metaKey === wantMeta &&
      e.ctrlKey === !mac &&
      !e.altKey &&
      e.shiftKey === spec.includes("Shift+")
    );
  }
  return matchShortcut(e, spec, mac);
}

/**
 * The format command for a keydown inside the editor, or null. Every format chord holds Ctrl/Cmd, so it is never
 * text for an IME: it also matches in the middle of a composition (by `event.code` when the IME reports
 * "Process"), and the command runs once the composition is committed (runFormat), instead of being dropped.
 */
export function formatForKey(e: KeyLike, mac: boolean): FormatKind | null {
  if (!e.ctrlKey && !e.metaKey) return null;
  for (const [kind, spec] of Object.entries(FORMAT_SHORTCUTS) as [FormatKind, string][])
    if (matches(e, spec, mac)) return kind;
  return null;
}

/**
 * Label slot 1..9 for Ctrl+Shift+digit (Cmd+Shift+digit also on Mac), or null. Matched by `event.code`, never by
 * `event.key`: with Shift held `key` is "!" "@" ... and differs per layout. Deliberately NOT gated on
 * `isComposing` / keyCode 229: a chord with Ctrl/Cmd is never text for the IME, and the handler commits the
 * composition itself before inserting (see labels/run.ts).
 */
export function labelSlotForKey(e: KeyLike, mac: boolean): number | null {
  if (!e.shiftKey || e.altKey) return null;
  const mod = mac ? e.metaKey !== e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!mod) return null;
  const m = /^Digit([1-9])$/.exec(e.code);
  return m ? Number(m[1]) : null;
}

/** Chord that resolves / reopens the label at the caret (or flips a checklist box); also shown in the Labels menu. */
export const RESOLVE_SHORTCUT = "Mod+Shift+Enter";

/**
 * Whether a keydown is the resolve chord. Like the label slots it is not gated on `isComposing`: a chord with
 * Ctrl/Cmd is never text for the IME, and the handler commits the composition before editing (labels/run.ts).
 */
export const isResolveKey = (e: KeyLike, mac: boolean): boolean =>
  matchShortcut(e, RESOLVE_SHORTCUT, mac);

/**
 * "Link to note": Cmd+Shift+K on a Mac, Alt+K elsewhere. Firefox on Windows and Linux opens its web console on
 * Ctrl+Shift+K (and Edge duplicates the tab), so that chord is not the default there; Firefox on a Mac uses
 * Cmd+Option+K for the console, which leaves Cmd+Shift+K free.
 */
export const linkShortcut = (mac: boolean): string => (mac ? "Mod+Shift+K" : "Alt+K");

/**
 * Whether a keydown is the link chord: `linkShortcut`, plus the older Ctrl+Shift+K on Windows and Linux where the
 * browser leaves it to the page (not in Firefox). Matched by `event.code`, so a Korean (or any non-Latin) layout
 * and the IME's own `key` values do not matter. Like the label chords it is not gated on composition: such a chord
 * is never text, and the handler commits the composition before it inserts. Ctrl+Alt (AltGr) never matches.
 */
export function isLinkChord(e: KeyLike, mac: boolean, firefox = false): boolean {
  if (e.code !== "KeyK") return false;
  if (mac) return e.metaKey && e.shiftKey && !e.ctrlKey && !e.altKey;
  if (e.metaKey) return false;
  if (e.altKey) return !e.ctrlKey && !e.shiftKey;
  return !firefox && e.ctrlKey && e.shiftKey;
}

/** Composition-related keydown that must stay with the IME (no list continuation, no indent). */
export const isImeKey = (e: Pick<KeyLike, "isComposing" | "keyCode">): boolean =>
  e.isComposing === true || e.keyCode === 229;

const noMods = (e: KeyLike) => !e.ctrlKey && !e.metaKey && !e.altKey;

/** Plain Enter (list continuation candidate). Shift+Enter is always a plain newline. */
export const isPlainEnter = (e: KeyLike): boolean =>
  e.key === "Enter" && !e.shiftKey && noMods(e) && !isImeKey(e);

/** Tab or Shift+Tab without other modifiers, outside a composition. */
export const isIndentKey = (e: KeyLike): boolean => e.key === "Tab" && noMods(e) && !isImeKey(e);
