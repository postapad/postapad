// Relay URLs are configuration (Settings > Sharing > Relays), never code. This module turns them into the
// origins the connect lock admits. Only wss: hosts and loopback ws: (local development relay) qualify; a relay
// address with a token or any credentials in the URL is refused (the token goes in `hello`).

/** Validated relay URL, or null. */
export function parseRelayUrl(raw: string): URL | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash) return null;
  if (u.protocol === "wss:") return u;
  if (u.protocol === "ws:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return u;
  return null;
}

/** The connect-src origin for a relay URL (scheme, host, port), or null when the URL is not allowed. */
export function relayOrigin(raw: string): string | null {
  const u = parseRelayUrl(raw);
  return u ? u.origin : null;
}

/** Sorted, unique origins of the enabled relays; invalid entries are skipped. */
export function relayConnectOrigins(urls: readonly string[]): string[] {
  const out = new Set<string>();
  for (const url of urls) {
    const o = relayOrigin(url);
    if (o) out.add(o);
  }
  return [...out].sort();
}

let source: () => readonly string[] = () => [];

/** The sharing settings register where the enabled relay URLs come from. Default: none, so nothing is admitted. */
export function setRelayUrlSource(fn: () => readonly string[]): void {
  source = fn;
}

/** Origins of the enabled relays right now (read by the connect lock at startup). */
export function enabledRelayOrigins(): string[] {
  return relayConnectOrigins(source());
}
