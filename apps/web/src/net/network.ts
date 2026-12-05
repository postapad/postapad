// The only module of the web app allowed to use network APIs (fetch, XMLHttpRequest, WebSocket, EventSource,
// sendBeacon); lint rejects them everywhere else. The page CSP (connect-src) still decides what may be reached.
// Every opt-in feature that needs the network goes through here, so a reviewer sees all of it in one place.

/** `fetch` for opt-in features. Nothing in the app calls this yet: it is local-first. */
export function networkFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return fetch(input, init);
}
