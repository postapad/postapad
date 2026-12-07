// Update check: the installer against the app's GitHub Releases, and (in parallel) the signed web layer. Main makes
// these requests only when asked: the user clicked "Check for updates" or turned on "Check for updates on start".
// No installer is downloaded or installed here; "Download installer" opens the Release page in the default browser.
import type { UpdateState } from "@postapad/core";
import { plainContentLength } from "../http-length";
import { parseReleaseList, pickUpdate, RELEASES_PAGE, type ReleaseInfo } from "./release";

export const DEFAULT_FEED_URL =
  "https://api.github.com/repos/postapad/postapad/releases?per_page=30";
const ALLOWED_HOSTS = new Set(["api.github.com"]);
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** Largest response body accepted (30 releases with long notes stay far below). */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;

/**
 * Whether main may request `url`: https to the GitHub API only. A local test server (http or https on the loopback
 * address) is accepted only when `allowLocal` is set, which main does for an unpackaged app only.
 */
export function isAllowedFeedUrl(url: string, allowLocal: boolean): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.username !== "" || u.password !== "") return false;
  if (u.protocol === "https:" && ALLOWED_HOSTS.has(u.hostname) && u.port === "") return true;
  return (
    allowLocal && (u.protocol === "http:" || u.protocol === "https:") && LOCAL_HOSTS.has(u.hostname)
  );
}

export type FetchLike = (
  url: string,
  init: { signal: AbortSignal; headers: Record<string, string>; redirect: "error" },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  /** When present the body is read from it in chunks and cut off at `MAX_BODY_BYTES`. */
  body?: {
    getReader(): {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel(): Promise<void>;
    };
  } | null;
}>;

/** Reads the body as text; null when it is larger than `MAX_BODY_BYTES` bytes. */
async function readCapped(res: Awaited<ReturnType<FetchLike>>): Promise<string | null> {
  if (!res.body) {
    const text = await res.text();
    return Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES ? null : text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface UpdaterDeps {
  /** Version of the running app (`app.getVersion()`). */
  currentVersion: string;
  /** null: updates are off in this build (unpackaged without a test feed). */
  feedUrl: string | null;
  allowLocalFeed: boolean;
  fetch: FetchLike;
  log: {
    info(event: string, fields?: Record<string, string | number | boolean | null>): void;
    error(event: string, fields?: Record<string, string | number | boolean | null>): void;
  };
  /** Sends the state to every app window. */
  emit(state: UpdateState): void;
  openExternal(url: string): Promise<void>;
  /** The web-layer check, run in parallel with every installer check (one setting covers both). */
  web?: { check(): Promise<unknown> };
  sleep?: (ms: number) => Promise<void>;
  /** Per attempt. */
  timeoutMs?: number;
  attempts?: number;
}

export interface Updater {
  check(): Promise<UpdateState>;
  download(): Promise<void>;
  state(): UpdateState;
}

type Outcome =
  | { kind: "ok"; body: string }
  | { kind: "no-releases" }
  | { kind: "fail"; code: string; retry: boolean };

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function createUpdater(deps: UpdaterDeps): Updater {
  const sleep = deps.sleep ?? wait;
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const attempts = Math.max(1, deps.attempts ?? 3);
  let current: UpdateState = { state: deps.feedUrl === null ? "disabled" : "idle" };
  let offered: ReleaseInfo | null = null;
  let running: Promise<UpdateState> | null = null;

  const set = (s: UpdateState): UpdateState => {
    current = s;
    deps.emit(s);
    return s;
  };

  async function attempt(url: string): Promise<Outcome> {
    const ctl = new AbortController();
    const timer = setTimeout(() => {
      ctl.abort();
    }, timeoutMs);
    try {
      const res = await deps.fetch(url, {
        signal: ctl.signal,
        redirect: "error",
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "Postapad-desktop",
        },
      });
      // A repository without public releases (or not public yet) answers 404: nothing to offer.
      if (res.status === 404) return { kind: "no-releases" };
      if (res.status === 403 || res.status === 429) {
        const limited = res.headers.get("x-ratelimit-remaining") === "0" || res.status === 429;
        return { kind: "fail", code: limited ? "rate-limited" : "http-403", retry: false };
      }
      if (res.status >= 500) return { kind: "fail", code: `http-${res.status}`, retry: true };
      if (res.status !== 200) return { kind: "fail", code: `http-${res.status}`, retry: false };
      // The GitHub API gzips its JSON: Content-Length then counts compressed bytes. readCapped counts decoded ones.
      const length = plainContentLength(res.headers);
      if (length !== null && length > MAX_BODY_BYTES)
        return { kind: "fail", code: "too-large", retry: false };
      const body = await readCapped(res);
      if (body === null) return { kind: "fail", code: "too-large", retry: false };
      return { kind: "ok", body };
    } catch {
      return { kind: "fail", code: ctl.signal.aborted ? "timeout" : "network", retry: true };
    } finally {
      clearTimeout(timer);
    }
  }

  async function run(): Promise<UpdateState> {
    const url = deps.feedUrl;
    if (url === null) return set({ state: "disabled" });
    if (!isAllowedFeedUrl(url, deps.allowLocalFeed)) {
      deps.log.error("update-feed-refused", {});
      return set({ state: "error", message: "feed-refused", releasesUrl: RELEASES_PAGE });
    }
    set({ state: "checking" });
    let out: Outcome = { kind: "fail", code: "network", retry: true };
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await sleep(1000 * 2 ** (i - 1));
      out = await attempt(url);
      if (out.kind !== "fail" || !out.retry) break;
    }
    if (out.kind === "fail") {
      deps.log.error("update-check-failed", { code: out.code });
      return set({ state: "error", message: out.code, releasesUrl: RELEASES_PAGE });
    }
    if (out.kind === "no-releases") {
      offered = null;
      deps.log.info("update-check", { result: "no-releases" });
      return set({ state: "none" });
    }
    let raw: unknown;
    try {
      raw = JSON.parse(out.body);
    } catch {
      deps.log.error("update-check-failed", { code: "not-json" });
      return set({ state: "error", message: "bad-response", releasesUrl: RELEASES_PAGE });
    }
    const parsed = parseReleaseList(raw);
    if (!parsed.ok) {
      deps.log.error("update-check-failed", { code: "bad-response", rule: parsed.rule });
      return set({ state: "error", message: "bad-response", releasesUrl: RELEASES_PAGE });
    }
    offered = pickUpdate(parsed.releases, deps.currentVersion);
    deps.log.info("update-check", {
      result: offered ? "available" : "none",
      version: offered?.version ?? null,
    });
    return set(
      offered
        ? {
            state: "available",
            version: offered.version,
            notes: offered.notes,
            notesUrl: offered.pageUrl,
          }
        : { state: "none" },
    );
  }

  return {
    check() {
      // Both requests start together; the web layer reports its own state on its own channel.
      running ??= Promise.all([run(), deps.web?.check().catch(() => undefined)])
        .then(([s]) => s)
        .finally(() => {
          running = null;
        });
      return running;
    },
    async download() {
      // No download in the app: the Release page has the installer. Without an offer, the list of releases.
      const url = current.state === "available" && offered ? offered.pageUrl : RELEASES_PAGE;
      deps.log.info("update-open-release-page", { offered: offered !== null });
      await deps.openExternal(url);
    },
    state: () => current,
  };
}
