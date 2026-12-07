// Test seam for an unpackaged app: `POSTAPAD_GITHUB_API=http://127.0.0.1:<port>` sends the requests that passed the
// pinned fetch's checks to a local server instead of `https://api.github.com`. A packaged app never calls this, and
// only a loopback http origin is accepted, so the seam cannot point main at another host.
import type { BaseFetch } from "./pinned-fetch";

const API = "https://api.github.com";

/** The loopback origin named by `value`, or `null` when it is not one (then nothing is rewritten). */
export function loopbackApiOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const u = new URL(value);
    const loopback =
      u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
    return u.protocol === "http:" && loopback && u.port !== "" ? u.origin : null;
  } catch {
    return null;
  }
}

/** `base` with `https://api.github.com` replaced by `origin` (when set); other URLs are left alone. */
export function withDevOrigin(base: BaseFetch, origin: string | null): BaseFetch {
  if (origin === null) return base;
  return (url, init) =>
    base(url.startsWith(`${API}/`) ? origin + url.slice(API.length) : url, init);
}
