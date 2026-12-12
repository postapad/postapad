// Debug option: an on-screen log of the keyboard and input events the page receives (keydown, beforeinput,
// composition), to investigate an occasionally dropped key. Off by default and only reachable from the command
// palette ("Show keystroke overlay"); it is off after every start and never stored. The
// listeners are passive observers in the capture phase: they never change or stop an event.
import { t } from "../i18n";
import { registerCommand } from "../commands/registry";
import { formatKeyEvent, pushLine } from "./keystroke-log";

const MAX_LINES = 14;
const EVENTS = [
  "keydown",
  "keyup",
  "beforeinput",
  "input",
  "compositionstart",
  "compositionupdate",
  "compositionend",
] as const;

let panel: HTMLElement | null = null;
let lines: string[] = [];
let onNow = false;

function onEvent(e: Event): void {
  if (!panel) return;
  lines = pushLine(lines, formatKeyEvent(e), MAX_LINES);
  panel.textContent = lines.join("\n");
}

function show(): void {
  if (panel) return;
  panel = document.createElement("pre");
  panel.className = "debug-keystrokes";
  panel.dataset.testid = "debug-keystrokes";
  panel.setAttribute("aria-hidden", "true"); // a developer aid, not content
  panel.setAttribute(
    "style",
    "position:fixed;right:8px;bottom:8px;z-index:100000;margin:0;padding:6px 8px;max-width:60vw;overflow:hidden;font:11px/1.35 monospace;color:#fff;background:rgba(0,0,0,0.78);border-radius:6px;pointer-events:none;white-space:pre",
  );
  document.body.append(panel);
  lines = [];
  for (const n of EVENTS) document.addEventListener(n, onEvent, { capture: true, passive: true });
}

function hide(): void {
  for (const n of EVENTS) document.removeEventListener(n, onEvent, { capture: true });
  panel?.remove();
  panel = null;
}

export const keystrokeOverlayOn = (): boolean => onNow;

export function setKeystrokeOverlay(on: boolean): void {
  onNow = on;
  if (on) show();
  else hide();
}

/** Registers the palette command. */
export function registerDebugCommands(): void {
  registerCommand({
    id: "debug.keystrokes",
    title: () => t("cmd.debug.keystrokes", "Show keystroke overlay (debug)"),
    description: () =>
      t(
        "cmd.debug.keystrokes.hint",
        "Shows the keys and input events the page receives, to track down a dropped key. Letters are not shown.",
      ),
    run: () => setKeystrokeOverlay(!onNow),
    checked: () => onNow,
  });
}
