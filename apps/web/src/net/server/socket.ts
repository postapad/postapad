// The real WebSocket and `fetch` for a Postapad server, adapted to the DOM-free `WsDirectSocket` of @postapad/protocol.
// The only place the app opens a server socket or asks a server for its info (lint bans network APIs outside net/).
// Each URL is checked again here, so an address the connect lock would not admit never reaches the constructor.
import { connectWsDirect, parseServerInfo, type ServerInfo } from "@postapad/protocol";
import type { WsDirectLink, WsDirectOpening, WsDirectSocket } from "@postapad/protocol";
import { isServerEndpoint, serverEndpoints } from "./origins";

/** The browser WebSocket for a server's `/v1/ws` address. */
export function createServerSocket(url: string): WsDirectSocket {
  if (!isServerEndpoint(url) || !url.endsWith("/v1/ws"))
    throw new Error("server address must be https: (or loopback http:) without credentials");
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const sock: WsDirectSocket = {
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: (data) => {
      ws.send(data);
    },
    close: (code, reason) => {
      ws.close(code, reason);
    },
  };
  ws.addEventListener("open", () => sock.onopen?.());
  ws.addEventListener("message", (e) => sock.onmessage?.({ data: e.data }));
  ws.addEventListener("close", (e) => sock.onclose?.({ code: e.code, reason: e.reason }));
  ws.addEventListener("error", (e) => sock.onerror?.(e));
  return sock;
}

const browserTimer = (fn: () => void, ms: number): (() => void) => {
  const h = setTimeout(fn, ms);
  return () => {
    clearTimeout(h);
  };
};

/** Opens a direct link to the server at `base` (its canonical base address). */
export function connectServerLink(base: string, opening: WsDirectOpening): Promise<WsDirectLink> {
  const e = serverEndpoints(base);
  if (!e) return Promise.reject(new Error("not a valid server address"));
  return connectWsDirect({
    createSocket: () => createServerSocket(e.ws),
    opening,
    setTimer: browserTimer,
  });
}

/** How long `/v1/info` may take before the server counts as unreachable. */
const INFO_TIMEOUT_MS = 10_000;

/**
 * `GET /v1/info` of the server at `base`: no credentials, no referrer, no redirects. Rejects when the server cannot be
 * reached or does not answer like a Postapad server.
 */
export async function fetchServerInfo(base: string): Promise<ServerInfo> {
  const e = serverEndpoints(base);
  if (!e) throw new Error("not a valid server address");
  const abort = new AbortController();
  const cancel = browserTimer(() => {
    abort.abort();
  }, INFO_TIMEOUT_MS);
  try {
    const res = await fetch(e.info, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: abort.signal,
    });
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    const info = parseServerInfo(await res.json());
    if (!info) throw new Error("not a Postapad server");
    return info;
  } finally {
    cancel();
  }
}
