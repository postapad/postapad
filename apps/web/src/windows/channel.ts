// The BroadcastChannel `postapad:windows` shared by the main window and the note windows. Messages are checked on
// arrival; anything that is not one of ours is dropped.
import { log } from "../debug/log";
import { WINDOWS_CHANNEL, parseWindowsMessage, type WindowsMessage } from "./route";

let channel: BroadcastChannel | null = null;
const handlers = new Set<(m: WindowsMessage) => void>();

function open(): BroadcastChannel | null {
  if (channel) return channel;
  if (typeof BroadcastChannel === "undefined") return null;
  channel = new BroadcastChannel(WINDOWS_CHANNEL);
  channel.onmessage = (e: MessageEvent) => {
    const m = parseWindowsMessage((e.data as { msg?: unknown } | null)?.msg);
    if (m) {
      log.debug("windows", "message in", { type: m.type });
      handlers.forEach((fn) => fn(m));
    }
  };
  return channel;
}

export function postWindows(msg: WindowsMessage): void {
  log.debug("windows", "message out", { type: msg.type });
  open()?.postMessage({ ns: "postapad", msg });
}

/** Listens for messages of other windows (never this page's own). Returns the unsubscribe function. */
export function onWindowsMessage(fn: (m: WindowsMessage) => void): () => void {
  open();
  handlers.add(fn);
  return () => void handlers.delete(fn);
}
