// Per-window IPC: keep the window on top, colour its caption buttons. Each handler acts on the sender's own window.
import { BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { CHANNELS } from "@postapad/core";
import { OVERLAY_HEIGHT, symbolColorFor, validateBarColor } from "./window-features";

export interface WindowIpcDeps {
  platform: NodeJS.Platform;
  /** Registers a handler that has already checked its sender. */
  handle(channel: string, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void;
  reject(channel: string, rule: string): never;
  /** The only argument, or a rejection when there is not exactly one. */
  oneArg(channel: string, args: unknown[]): unknown;
}

/** Handlers that act on the window the request came from. */
export function registerWindowIpc(deps: WindowIpcDeps): void {
  const own = (e: IpcMainInvokeEvent): BrowserWindow | null => {
    const w = BrowserWindow.fromWebContents(e.sender);
    return w && !w.isDestroyed() ? w : null;
  };
  deps.handle(CHANNELS.windowAlwaysOnTop, (e, ...args) => {
    const on = deps.oneArg(CHANNELS.windowAlwaysOnTop, args);
    if (typeof on !== "boolean") return deps.reject(CHANNELS.windowAlwaysOnTop, "boolean");
    const w = own(e);
    if (!w) return false;
    // "floating" keeps it above ordinary windows without covering system dialogs.
    w.setAlwaysOnTop(on, "floating");
    // Windows only (other window managers apply it asynchronously, so a re-toggle would flicker): it sometimes ignores the first request (the window then keeps a stale z-order state and every further
    // request with the same value is a no-op). Switching the other way and asking again always takes effect.
    if (deps.platform === "win32" && w.isAlwaysOnTop() !== on) {
      w.setAlwaysOnTop(!on, "floating");
      w.setAlwaysOnTop(on, "floating");
    }
    return w.isAlwaysOnTop();
  });
  deps.handle(CHANNELS.windowIsAlwaysOnTop, (e, ...args) => {
    if (args.length > 0) return deps.reject(CHANNELS.windowIsAlwaysOnTop, "no-arguments");
    return own(e)?.isAlwaysOnTop() ?? false;
  });
  deps.handle(CHANNELS.windowFocus, (e, ...args) => {
    if (args.length > 0) return deps.reject(CHANNELS.windowFocus, "no-arguments");
    const w = own(e);
    if (!w) return;
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
  });
  deps.handle(CHANNELS.windowTitleBar, (e, ...args) => {
    const c = validateBarColor(deps.oneArg(CHANNELS.windowTitleBar, args));
    if (c === null) return deps.reject(CHANNELS.windowTitleBar, "color");
    const w = own(e);
    if (w && deps.platform === "win32") {
      w.setTitleBarOverlay({ color: c, symbolColor: symbolColorFor(c), height: OVERLAY_HEIGHT });
    }
  });
}
