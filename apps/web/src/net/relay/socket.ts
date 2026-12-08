// The real WebSocket, adapted to the DOM-free RelaySocket of @postapad/protocol. This is the only place the app
// opens a relay socket (lint bans WebSocket outside net/). The URL is checked again here, so a URL that the
// connect lock would not admit never reaches the constructor.
import { RelayClient, type RelayClientOptions, type RelaySocket } from "@postapad/protocol";
import { parseRelayUrl } from "./origins";

export function createRelaySocket(url: string): RelaySocket {
  if (!parseRelayUrl(url))
    throw new Error("relay URL must be wss: (or loopback ws:) without credentials");
  const ws = new WebSocket(url);
  const sock: RelaySocket = {
    get binaryType() {
      return ws.binaryType;
    },
    set binaryType(v: string) {
      ws.binaryType = v === "blob" ? "blob" : "arraybuffer";
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: (data) => ws.send(data),
    close: (code, reason) => ws.close(code, reason),
  };
  ws.addEventListener("open", () => sock.onopen?.());
  ws.addEventListener("message", (e) => sock.onmessage?.({ data: e.data }));
  ws.addEventListener("close", (e) => sock.onclose?.({ code: e.code, reason: e.reason }));
  ws.addEventListener("error", (e) => sock.onerror?.(e));
  return sock;
}

/** Browser clock and randomness for the relay client (Web Crypto, `setTimeout`). */
export const browserRelayClock: RelayClientOptions["clock"] = {
  now: () => Date.now(),
  setTimer: (fn, ms) => {
    const h = setTimeout(fn, ms);
    return () => clearTimeout(h);
  },
  random: () => crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32,
  randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
};

/** A relay client for a configured URL with the browser socket and clock. The token is passed in `authToken` only. */
export function createRelayClient(
  options: Omit<RelayClientOptions, "createSocket" | "clock">,
): RelayClient {
  return new RelayClient({ ...options, createSocket: createRelaySocket, clock: browserRelayClock });
}
