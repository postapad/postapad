// DOM wiring of the keymap: composition tracking and the global keydown handlers.
import { createCompositionTracker, resolveBinding, type KeyLike } from "./keymap";
import { keyBindings, runCommand } from "./registry";
import { isMac } from "./platform";

export function isEditableTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || typeof el.tagName !== "string") return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = (el as HTMLInputElement).type;
    return !["button", "checkbox", "radio", "range", "submit", "reset", "color", "file"].includes(
      type,
    );
  }
  return false;
}

/** Install the shortcut layer once. Returns an uninstall function. */
export function installShortcutLayer(win: Window = window): () => void {
  const composition = createCompositionTracker();
  const onStart = () => composition.start();
  const onEnd = () => composition.end();
  const onBlur = () => composition.end(); // a composition cannot outlive focus loss (window or element)

  const handler = (phase: "capture" | "bubble") => (ev: Event) => {
    const e = ev as KeyboardEvent;
    if (phase === "bubble" && e.defaultPrevented) return;
    const hit = resolveBinding(e as KeyLike, keyBindings(), {
      mac: isMac(),
      phase,
      editable: isEditableTarget(e.target),
      dialogOpen: !!win.document.querySelector("dialog[open]"),
      composition,
    });
    if (!hit) return;
    e.preventDefault();
    if (phase === "capture") e.stopPropagation();
    void runCommand(hit.id);
  };
  const onCapture = handler("capture");
  const onBubble = handler("bubble");

  win.addEventListener("compositionstart", onStart, true);
  win.addEventListener("compositionend", onEnd, true);
  win.addEventListener("blur", onBlur, true); // capture: also element blurs, which do not bubble
  win.addEventListener("keydown", onCapture, true);
  win.addEventListener("keydown", onBubble);
  return () => {
    win.removeEventListener("compositionstart", onStart, true);
    win.removeEventListener("compositionend", onEnd, true);
    win.removeEventListener("blur", onBlur, true);
    win.removeEventListener("keydown", onCapture, true);
    win.removeEventListener("keydown", onBubble);
  };
}
