// Pure part of the keystroke overlay (DOM-free, unit-tested): how one keyboard or input event becomes a line of text.
// Printable characters are never shown (only that a character key was pressed), so the overlay cannot leak what is
// being typed; control keys, codes, input types and the composition flag are what a dropped-key hunt needs.

export interface KeyEventInfo {
  type: string;
  key?: string;
  code?: string;
  inputType?: string;
  data?: string | null;
  isComposing?: boolean;
  keyCode?: number;
  defaultPrevented?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

const mods = (e: KeyEventInfo): string =>
  `${e.ctrlKey ? "Ctrl+" : ""}${e.metaKey ? "Meta+" : ""}${e.altKey ? "Alt+" : ""}${e.shiftKey ? "Shift+" : ""}`;

/** A key name safe to show: named keys as they are, any single printable character as "char". */
export function safeKey(key: string | undefined): string {
  if (key === undefined) return "-";
  if (key === " ") return "Space";
  return Array.from(key).length === 1 ? "char" : key;
}

/** One overlay line, e.g. `keydown Backspace code=Backspace composing=no keyCode=8` or `beforeinput deleteContentBackward`. */
export function formatKeyEvent(e: KeyEventInfo): string {
  const prevented = e.defaultPrevented ? " prevented" : "";
  if (e.type === "keydown" || e.type === "keyup")
    return `${e.type} ${mods(e)}${safeKey(e.key)} code=${e.code ?? "-"} composing=${e.isComposing ? "yes" : "no"} keyCode=${String(e.keyCode ?? 0)}${prevented}`;
  if (e.type === "beforeinput" || e.type === "input")
    return `${e.type} ${e.inputType ?? "-"} composing=${e.isComposing ? "yes" : "no"} len=${String(e.data?.length ?? 0)}${prevented}`;
  return e.type; // compositionstart / compositionupdate / compositionend
}

/** The last `max` lines, newest last. */
export function pushLine(lines: readonly string[], line: string, max: number): string[] {
  const next = [...lines, line];
  return next.length > max ? next.slice(next.length - max) : next;
}
