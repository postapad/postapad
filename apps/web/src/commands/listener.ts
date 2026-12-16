// DOM wiring of the keymap: composition tracking and the global keydown handlers.
import { createCompositionTracker, resolveBinding, resolveDeferredBinding } from "./keymap";
import { activeKeyBindings, getCommand, runCommand } from "./registry";
import { isForwardedKeyEvent } from "../plugins/sandbox/keys";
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

/** How long a Ctrl/Cmd shortcut pressed mid-composition waits for the commit before it is dropped. */
const COMMIT_WAIT_MS = 1500;
/** After compositionend the editor may still apply the committed text (Safari reports it up to 20 ms late). */
const AFTER_COMMIT_MS = 30;

/** Install the shortcut layer once. Returns an uninstall function. */
export function installShortcutLayer(win: Window = window): () => void {
  const composition = createCompositionTracker();
  // A Ctrl/Cmd capture shortcut (Save) pressed while composing: it runs once the syllable is committed, never on
  // the half-composed text. Dropped if the composition does not end soon, or a new one has started by then.
  let deferred: { id: string; timer: ReturnType<typeof setTimeout> | null } | null = null;
  const runDeferred = () => {
    if (!deferred) return;
    const { id, timer } = deferred;
    deferred = null;
    if (timer) clearTimeout(timer);
    setTimeout(() => {
      if (!composition.composing) void runCommand(id, "shortcut");
    }, AFTER_COMMIT_MS);
  };
  const defer = (id: string) => {
    if (deferred?.timer) clearTimeout(deferred.timer);
    // Safari fires compositionend before the committing keydown: nothing left to wait for.
    if (!composition.composing) {
      deferred = { id, timer: null };
      runDeferred();
      return;
    }
    deferred = { id, timer: setTimeout(() => (deferred = null), COMMIT_WAIT_MS) };
  };
  const onStart = () => composition.start();
  const onEnd = () => {
    composition.end();
    runDeferred();
  };
  const onBlur = onEnd; // a composition cannot outlive focus loss (window or element)

  const handler = (phase: "capture" | "bubble") => (ev: Event) => {
    const e = ev as KeyboardEvent;
    if (phase === "bubble" && e.defaultPrevented) return;
    const bindings = activeKeyBindings();
    const ctx = {
      mac: isMac(),
      phase,
      editable: isEditableTarget(e.target),
      dialogOpen: !!win.document.querySelector("dialog[open]"),
      composition,
    };
    const forwarded = isForwardedKeyEvent(e);
    const later = resolveDeferredBinding(e, bindings, ctx);
    if (later) {
      if (forwarded && getCommand(later.id)?.noForward) return;
      e.preventDefault(); // not stopPropagation: the editor still sees the key for its IME bookkeeping
      defer(later.id);
      return;
    }
    const hit = resolveBinding(e, bindings, ctx);
    if (!hit) return;
    if (forwarded && getCommand(hit.id)?.noForward) return; // a plugin frame may not reach this command
    e.preventDefault();
    if (phase === "capture") e.stopPropagation();
    void runCommand(hit.id, "shortcut");
  };
  const onCapture = handler("capture");
  const onBubble = handler("bubble");

  win.addEventListener("compositionstart", onStart, true);
  win.addEventListener("compositionend", onEnd, true);
  win.addEventListener("blur", onBlur, true); // capture: also element blurs, which do not bubble
  win.addEventListener("keydown", onCapture, true);
  win.addEventListener("keydown", onBubble);
  return () => {
    if (deferred?.timer) clearTimeout(deferred.timer);
    deferred = null;
    win.removeEventListener("compositionstart", onStart, true);
    win.removeEventListener("compositionend", onEnd, true);
    win.removeEventListener("blur", onBlur, true);
    win.removeEventListener("keydown", onCapture, true);
    win.removeEventListener("keydown", onBubble);
  };
}
