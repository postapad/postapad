// Postapad server addresses are configuration (the user adds a server or redeems an invite), never code. This module
// checks them and turns them into the endpoints and the origins the connect lock admits. Only https: hosts and loopback
// http: (an embedded or local test server) qualify; an address with credentials, a query or a fragment is refused, so
// nothing secret can ride in it. The WebSocket and `/v1/info` URLs are derived from the base address here only.

/** The server's base address in its canonical form (`https://host[:port][/prefix]`, no trailing slash), or null. */
export function normalizeServerUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash) return null;
  // A WebSocket address of the endpoint is accepted too and stored as its base address.
  if (u.protocol === "wss:") u.protocol = "https:";
  else if (u.protocol === "ws:") u.protocol = "http:";
  const loopback = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) return null;
  let path = u.pathname.replace(/\/+$/, "");
  if (path.endsWith("/v1/ws")) path = path.slice(0, -"/v1/ws".length);
  else if (path.endsWith("/v1/info")) path = path.slice(0, -"/v1/info".length);
  return `${u.origin}${path}`;
}

export interface ServerEndpoints {
  /** The canonical base address. */
  readonly base: string;
  /** `GET /v1/info`. */
  readonly info: string;
  /** `GET /v1/ws` as a WebSocket address. */
  readonly ws: string;
  /** What the connect lock admits for this server: its http(s) and ws(s) origins. */
  readonly origins: readonly string[];
}

export function serverEndpoints(raw: string): ServerEndpoints | null {
  const base = normalizeServerUrl(raw);
  if (base === null) return null;
  const u = new URL(base);
  const wsScheme = u.protocol === "https:" ? "wss:" : "ws:";
  const wsBase = `${wsScheme}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
  return {
    base,
    info: `${base}/v1/info`,
    ws: `${wsBase}/v1/ws`,
    origins: [u.origin, `${wsScheme}//${u.host}`],
  };
}

/** True when `url` is the WebSocket or info address of an acceptable server address. */
export function isServerEndpoint(url: string): boolean {
  const e = serverEndpoints(url);
  return e !== null && (e.ws === url || e.info === url);
}

/** Sorted, unique origins of the given server addresses; invalid entries are skipped. */
export function serverConnectOrigins(urls: readonly string[]): string[] {
  const out = new Set<string>();
  for (const url of urls) for (const o of serverEndpoints(url)?.origins ?? []) out.add(o);
  return [...out].sort();
}
