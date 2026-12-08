// Plugin frame lifecycle (docs/PLUGINS.md section 7): create one opaque-origin sandboxed frame per visible surface (or
// one hidden background frame), hand it its MessagePort and bundle once, and remove it when it stops.
//
// - The frame is `<iframe sandbox="allow-scripts" srcdoc>`: no allow-same-origin, popups, forms, modals or top
//   navigation, so its origin is opaque and the app's storage, cookies and DOM are out of reach.
// - The port and the verified bundle go to the frame on its FIRST load only. Any later load means the document was
//   replaced (the plugin navigated or reloaded its frame): the frame is removed at once and never re-armed.
// - The app never listens to window messages from plugin frames; everything goes over the port.
import type { PluginManifest } from "@postapad/plugin-api";
import { lockFramesForPlugins, pluginsLocked } from "../../embeds/frame-lock";
import { PLUGIN_HOST_DOCUMENT } from "./host-document";
import { dispatchForwardedKey } from "./keys";
import { PluginConnection, type ConnectionOptions, type StopReason } from "./transport";
import "./sandbox.css";

export interface PluginFrameOptions extends ConnectionOptions {
  manifest: PluginManifest;
  /** Element the frame goes into (the view, slot, or a hidden holder for the background frame). */
  container: HTMLElement;
  /** Verified bytes of the manifest's `main` file (a single-file ES module that exports `activate(port)`). */
  code: Uint8Array;
  /** Accessible name of the frame. */
  title: string;
}

export interface PluginFrame {
  readonly element: HTMLIFrameElement;
  readonly connection: PluginConnection;
  /** Removes the frame and closes its port (reason `closed`). */
  close(): void;
}

/** Thrown when plugins may not start in this document (safe mode). */
export class PluginsLockedError extends Error {
  constructor() {
    super("plugins are off in this window (safe mode)");
    this.name = "PluginsLockedError";
  }
}

export function createPluginFrame(o: PluginFrameOptions): PluginFrame {
  if (pluginsLocked()) throw new PluginsLockedError();
  lockFramesForPlugins();
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.referrerPolicy = "no-referrer";
  frame.title = o.title;
  frame.className = "plugin-frame";
  frame.dataset.plugin = o.manifest.id;
  if (o.surface.kind === "background") {
    frame.hidden = true;
    frame.tabIndex = -1;
    frame.setAttribute("aria-hidden", "true");
  }
  frame.srcdoc = PLUGIN_HOST_DOCUMENT;

  const channel = new MessageChannel();
  const connection = new PluginConnection(channel.port1, {
    ...o,
    onKey: (key) => {
      // Only a frame the user is typing in is replayed; a background frame never is (keys.ts).
      if (o.surface.kind !== "background") dispatchForwardedKey(frame, key);
      o.onKey?.(key);
    },
    onStop: (reason: StopReason) => {
      frame.removeEventListener("load", onLoad);
      frame.remove();
      o.onStop?.(reason);
    },
  });

  let loads = 0;
  const onLoad = () => {
    loads++;
    if (loads > 1) {
      connection.stop("navigated");
      return;
    }
    const win = frame.contentWindow;
    if (!win) {
      connection.stop("failed");
      return;
    }
    const code = new ArrayBuffer(o.code.byteLength); // a copy: the transfer detaches it
    new Uint8Array(code).set(o.code);
    // "*": the frame's origin is opaque, so no origin string can name it. Only this first document gets the port.
    win.postMessage({ postapad: "plugin-init", code }, "*", [channel.port2, code]);
  };
  frame.addEventListener("load", onLoad);
  o.container.append(frame);

  return {
    element: frame,
    connection,
    close: () => {
      connection.stop("closed");
    },
  };
}
