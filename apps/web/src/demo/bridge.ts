// The demo talks to the page around it (the website) with two small messages, nothing else. Only the page that
// frames it, on the same origin, is heard and spoken to; every incoming message is checked as data, never run.
import { setSettings } from "../settings/store";
import type { DemoTheme, SceneName } from "./flags";

const TYPE = "postapad-demo";

function parentOnSameOrigin(): Window | null {
  if (window.parent === window) return null;
  try {
    return window.parent.location.origin === window.location.origin ? window.parent : null;
  } catch {
    return null; // another origin: reading it throws
  }
}

/** A message from the framing page: same origin (never an opaque one) and sent by that very window. */
export function isTrustedMessage(
  ev: { origin: string; source: unknown },
  ownOrigin: string,
  parent: unknown,
): boolean {
  return ev.origin === ownOrigin && ownOrigin !== "null" && ev.source === parent;
}

/** The theme a message asks for, or null when the message is not exactly that. */
export function themeFromMessage(data: unknown): DemoTheme | null {
  if (typeof data !== "object" || data === null) return null;
  const m = data as Record<string, unknown>;
  if (m.type !== TYPE || m.event !== "theme") return null;
  return m.theme === "light" || m.theme === "dark" ? m.theme : null;
}

/** Something is open that Escape belongs to: a dialog, the palette, a menu. */
const overlayOpen = (): boolean =>
  document.querySelector('dialog[open], [role="dialog"], [role="menu"], [role="listbox"]') !== null;

export interface Bridge {
  /** The scene is on screen. */
  ready(scene: SceneName, error?: boolean): void;
}

export function startBridge(): Bridge {
  const parent = parentOnSameOrigin();
  if (parent) {
    window.addEventListener("message", (ev) => {
      if (!isTrustedMessage(ev, window.location.origin, parent)) return;
      const theme = themeFromMessage(ev.data);
      if (theme) setSettings({ theme });
    });
    // Escape that reached the window unused: the page around lets the keyboard user leave the frame.
    window.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape" || ev.defaultPrevented || ev.isComposing || overlayOpen()) return;
      parent.postMessage({ type: TYPE, event: "escape" }, window.location.origin);
    });
  }
  return {
    ready(scene, error = false) {
      parent?.postMessage(
        { type: TYPE, event: "ready", scene, ...(error ? { error: true } : {}) },
        window.location.origin,
      );
    },
  };
}
