// The only module of the web app allowed to use network APIs (fetch, XMLHttpRequest, WebSocket, EventSource,
// sendBeacon); lint rejects them everywhere else. The page CSP (connect-src) still decides what may be reached.
// Every opt-in feature that needs the network goes through here, so a reviewer sees all of it in one place.

import { log } from "../debug/log";

/** The host of a request, for the debug log (never the path or query). */
function hostOf(input: RequestInfo | URL): string {
  try {
    const u = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      location.href,
    );
    return u.host;
  } catch {
    return "?";
  }
}

/** `fetch` for opt-in features. Nothing in the app calls this yet: it is local-first. */
export function networkFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const host = hostOf(input);
  const method = init?.method ?? "GET";
  const t0 = performance.now();
  return fetch(input, init).then(
    (r) => {
      log.info("net", "fetch", {
        host,
        method,
        status: r.status,
        ms: Math.round(performance.now() - t0),
      });
      return r;
    },
    (err: unknown) => {
      log.warn("net", "fetch failed", {
        host,
        method,
        error: err instanceof Error ? err.name : "error",
      });
      throw err;
    },
  );
}
