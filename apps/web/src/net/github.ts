// GitHub REST calls of the opt-in git backup (web only; the desktop app calls GitHub from Electron main). Only
// `https://api.github.com` is reachable from here, redirects are never followed and nothing is cached. The page CSP
// must also list the origin in `connect-src`; until it does, the browser refuses the request.

export const GITHUB_API_ORIGIN = "https://api.github.com";
/** Upper bound per request, whatever signal the caller passes (the transport sets shorter ones). */
const HARD_TIMEOUT_MS = 5 * 60 * 1000;

/** `fetch` restricted to `https://api.github.com`; rejects with a `TypeError` for any other URL. */
export function githubFetch(url: string, init: RequestInit = {}): Promise<Response> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return Promise.reject(new TypeError("Not a GitHub API URL"));
  }
  if (parsed.origin !== GITHUB_API_ORIGIN || parsed.username !== "" || parsed.password !== "")
    return Promise.reject(new TypeError("Not a GitHub API URL"));
  const signals = [AbortSignal.timeout(HARD_TIMEOUT_MS)];
  if (init.signal) signals.push(init.signal);
  return fetch(parsed.toString(), {
    ...init,
    redirect: "manual",
    credentials: "omit",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.any(signals),
  });
}
