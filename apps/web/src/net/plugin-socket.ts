// The real WebSocket for `net.socket` of plugins (lint bans network APIs outside net/). The broker has already checked
// the URL against the plugin's manifest and grant; here it is checked once more for its shape, and the connect lock
// (connect-lock.ts) is the browser's own second check.
import { socketOrigin } from "@postapad/plugin-api";
import type { SocketLike } from "../plugins/broker";

/** Opens a plugin's WebSocket. Throws for a URL that is not `wss://` (or `ws://` on localhost). */
export function openPluginSocket(url: string, protocols: readonly string[]): SocketLike {
  if (!socketOrigin(url)) throw new Error("not a socket address a plugin may use");
  const ws = new WebSocket(url, [...protocols]);
  return ws as unknown as SocketLike;
}
