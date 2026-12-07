// The composer's keys, pure so the IME rule is testable: a key that belongs to a composition never sends.
import { isComposingKey } from "../../ime-key";

export type ComposerKeyEvent = Pick<
  KeyboardEvent,
  "key" | "shiftKey" | "ctrlKey" | "metaKey" | "altKey" | "isComposing" | "keyCode"
>;

/**
 * "send": Enter, Ctrl/Cmd+Enter; "newline": Shift+Enter (left to the browser); null: not ours, or the key belongs to an
 * IME composition (the browser has committed or is still composing: never send, never swallow).
 */
export function composerKey(e: ComposerKeyEvent): "send" | "newline" | null {
  if (isComposingKey(e as KeyboardEvent)) return null;
  if (e.key !== "Enter") return null;
  if (e.altKey) return null;
  if (e.shiftKey) return "newline";
  return "send"; // Enter, Ctrl+Enter, Cmd+Enter
}
