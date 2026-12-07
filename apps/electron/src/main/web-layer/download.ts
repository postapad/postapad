// Network side of web-layer updates (main process only): the feed allowlist, capped GETs with timeout and retry for
// the manifest and signature, and the download of the missing blobs of a verified manifest (per-file
// timeout, retry with backoff, file-level resume, cancellable). Every byte is checked against the signed manifest.
// fetch decodes a Content-Encoding (the feed host gzips text files), so sizes and caps count the decoded bytes read;
// Content-Length is only an early check for a body without an encoding.
import { plainContentLength } from "../http-length";
import { fileEntry, servedPaths, type ReleaseManifestV2 } from "./manifest";
import { BlobWriteError, type WebStore } from "./store";
import type { WebLayerError } from "@postapad/core";

export const DEFAULT_WEB_FEED = "https://postapad.isaack.dev/";
const ALLOWED_HOSTS = new Set(["postapad.isaack.dev"]);
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const USER_AGENT = "Postapad-desktop";

export interface FetchResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body: {
    getReader(): {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel(): Promise<void>;
    };
  } | null;
}

export type WebFetch = (
  url: string,
  init: {
    signal: AbortSignal;
    headers: Record<string, string>;
    redirect: "error";
    credentials: "omit";
  },
) => Promise<FetchResponse>;

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

/** Real sleep for backoff (liveness only: it never orders a store write). */
export const realSleep: Sleep = (ms, signal) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });

/** https to postapad.isaack.dev (no port, no credentials); loopback http(s) only when `allowLocal` (unpackaged). */
export function isAllowedWebFeed(url: string, allowLocal: boolean): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") return false;
  if (!u.pathname.endsWith("/")) return false;
  if (u.protocol === "https:" && ALLOWED_HOSTS.has(u.hostname) && u.port === "") return true;
  return (
    allowLocal && (u.protocol === "http:" || u.protocol === "https:") && LOCAL_HOSTS.has(u.hostname)
  );
}

/** URL of a release file under the feed: each segment percent-encoded, `?h=` defeats the CDN cache. */
export function fileUrl(feed: string, path: string, sha256: string): string {
  const rel = path.split("/").map(encodeURIComponent).join("/");
  return `${new URL(rel, feed).href}?h=${sha256.slice(0, 16)}`;
}

type Attempt =
  | { kind: "ok"; res: FetchResponse; done: () => void }
  | { kind: "fail"; code: WebLayerError; retry: boolean; status?: number };

/** One GET with its own timeout, linked to `outer`. On "ok" the caller reads the body and then calls `done()`. */
async function attemptGet(
  fetch: WebFetch,
  url: string,
  timeoutMs: number,
  outer: AbortSignal | undefined,
): Promise<Attempt> {
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeoutMs);
  const onOuter = (): void => {
    ctl.abort();
  };
  outer?.addEventListener("abort", onOuter, { once: true });
  const done = (): void => {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onOuter);
  };
  if (outer?.aborted) ctl.abort();
  try {
    const res = await fetch(url, {
      signal: ctl.signal,
      redirect: "error",
      credentials: "omit",
      headers: { "User-Agent": USER_AGENT },
    });
    if (res.status !== 200) {
      done();
      await res.body
        ?.getReader()
        .cancel()
        .catch(() => undefined);
      return { kind: "fail", code: "http", retry: res.status >= 500, status: res.status };
    }
    return { kind: "ok", res, done: done };
  } catch {
    done();
    return { kind: "fail", code: timedOut ? "timeout" : "offline", retry: true };
  }
}

async function* chunksOf(res: FetchResponse): AsyncGenerator<Uint8Array> {
  if (!res.body) return;
  const reader = res.body.getReader();
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        return;
      }
      if (value) yield value;
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined);
  }
}

export type GetResult =
  | { readonly ok: true; readonly bytes: Buffer }
  | { readonly ok: false; readonly code: WebLayerError | "cancelled"; readonly status?: number };

export interface RetryOptions {
  readonly sleep: Sleep;
  readonly timeoutMs: number;
  /** Total attempts (first try included). */
  readonly attempts: number;
  readonly signal?: AbortSignal;
}

/**
 * GET of a small file (manifest, signature) capped at `cap` bytes, with retry on network errors, timeouts and 5xx
 * (backoff 1 s, 2 s, ...). Any other status is returned at once (404 included, so the caller can tell "unsigned").
 */
export async function getCapped(
  fetch: WebFetch,
  url: string,
  cap: number,
  opts: RetryOptions,
): Promise<GetResult> {
  let last: GetResult = { ok: false, code: "offline" };
  for (let i = 0; i < Math.max(1, opts.attempts); i++) {
    if (i > 0) await opts.sleep(1000 * 2 ** (i - 1), opts.signal);
    if (opts.signal?.aborted) return { ok: false, code: "cancelled" };
    const a = await attemptGet(fetch, url, opts.timeoutMs, opts.signal);
    if (a.kind === "fail") {
      last = { ok: false, code: a.code, status: a.status };
      if (!a.retry) return last;
      continue;
    }
    try {
      const length = plainContentLength(a.res.headers);
      if (length !== null && length > cap) {
        await a.res.body
          ?.getReader()
          .cancel()
          .catch(() => undefined);
        return { ok: false, code: "too-large" };
      }
      const parts: Uint8Array[] = [];
      let total = 0;
      let tooLarge = false;
      try {
        for await (const chunk of chunksOf(a.res)) {
          total += chunk.byteLength;
          if (total > cap) {
            tooLarge = true;
            break;
          }
          parts.push(chunk);
        }
      } catch {
        last = { ok: false, code: opts.signal?.aborted ? "cancelled" : "offline" };
        if (opts.signal?.aborted) return last;
        continue;
      }
      if (tooLarge) return { ok: false, code: "too-large" };
      return { ok: true, bytes: Buffer.concat(parts) };
    } finally {
      a.done();
    }
  }
  return last;
}

export interface EmbeddedFiles {
  /** sha256 → path in the embedded layer. */
  readonly hashes: ReadonlyMap<string, string>;
  read(path: string): Promise<Uint8Array>;
}

export interface BlobJob {
  readonly sha256: string;
  readonly size: number;
  /** A served path of the release with this content (the first in sort order). */
  readonly path: string;
}

export interface DownloadPlan {
  /** Blobs to fetch from the feed. */
  readonly fetch: readonly BlobJob[];
  /** Blobs to copy from the embedded layer (verified like a download). */
  readonly copy: readonly BlobJob[];
  readonly fetchBytes: number;
  /** Sum of the sizes of every served file of the release. */
  readonly totalBytes: number;
}

/** What is missing from the store, deduplicated by hash; a hash the embedded layer has is copied, not fetched. */
export async function planDownload(
  manifest: ReleaseManifestV2,
  store: Pick<WebStore, "hasBlob">,
  embedded: Pick<EmbeddedFiles, "hashes">,
): Promise<DownloadPlan> {
  const seen = new Set<string>();
  const fetch: BlobJob[] = [];
  const copy: BlobJob[] = [];
  let fetchBytes = 0;
  let totalBytes = 0;
  for (const path of servedPaths(manifest)) {
    const f = fileEntry(manifest, path);
    if (!f) continue;
    totalBytes += f.size;
    if (seen.has(f.sha256)) continue;
    seen.add(f.sha256);
    if (await store.hasBlob(f.sha256, f.size)) continue;
    const job = { sha256: f.sha256, size: f.size, path };
    if (embedded.hashes.has(f.sha256)) copy.push(job);
    else {
      fetch.push(job);
      fetchBytes += f.size;
    }
  }
  return { fetch, copy, fetchBytes, totalBytes };
}

export interface DownloadOptions {
  readonly feed: string;
  readonly fetch: WebFetch;
  readonly embedded: EmbeddedFiles;
  readonly signal: AbortSignal;
  readonly onProgress: (doneBytes: number, totalBytes: number) => void;
  readonly sleep?: Sleep;
  /** Per file attempt (default 30 s). */
  readonly timeoutMs?: number;
  /** Files at a time (default 4). */
  readonly parallel?: number;
  /** Retries after a network error, timeout or 5xx (default 2: backoff 1 s, 2 s). */
  readonly retries?: number;
}

export type DownloadResult =
  | { readonly ok: true; readonly fetched: number; readonly copied: number }
  | { readonly ok: false; readonly code: WebLayerError | "cancelled" };

class JobError extends Error {
  constructor(readonly code: WebLayerError | "cancelled") {
    super(code);
  }
}

/**
 * Downloads every blob of `manifest` the store lacks. Finished blobs stay in the store whatever happens next, so a
 * later call fetches only the rest. Resolves only after every started write settled (no write outlives the call).
 */
export async function downloadMissing(
  manifest: ReleaseManifestV2,
  store: WebStore,
  opts: DownloadOptions,
): Promise<DownloadResult> {
  const sleep = opts.sleep ?? realSleep;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const retries = opts.retries ?? 2;
  const plan = await planDownload(manifest, store, opts.embedded);
  const inner = new AbortController();
  const onOuter = (): void => {
    inner.abort();
  };
  opts.signal.addEventListener("abort", onOuter, { once: true });
  if (opts.signal.aborted) inner.abort();
  let done = 0;
  let failure: WebLayerError | null = null;
  opts.onProgress(0, plan.fetchBytes);

  async function copyJob(job: BlobJob): Promise<boolean> {
    const path = opts.embedded.hashes.get(job.sha256);
    if (path === undefined) return false;
    try {
      const bytes = await opts.embedded.read(path);
      await store.putBlob(job.sha256, job.size, [bytes], { signal: inner.signal });
      return true;
    } catch (e) {
      if (e instanceof BlobWriteError && e.code === "disk") throw new JobError("disk");
      if (inner.signal.aborted) throw new JobError("cancelled");
      return false; // unreadable or different embedded file: fetch it instead
    }
  }

  async function fetchJob(job: BlobJob): Promise<void> {
    const url = fileUrl(opts.feed, job.path, job.sha256);
    let transient = 0;
    let mismatches = 0;
    for (;;) {
      if (inner.signal.aborted) throw new JobError("cancelled");
      const a = await attemptGet(opts.fetch, url, timeoutMs, inner.signal);
      let code: WebLayerError;
      let retry: boolean;
      if (a.kind === "fail") {
        code = a.code;
        retry = a.retry;
      } else {
        let got = 0;
        try {
          // Only a plain body's Content-Length is its size. putBlob counts the decoded bytes, stops as soon as they
          // exceed job.size (an oversized or endless stream never fills the disk) and checks size and hash.
          const length = plainContentLength(a.res.headers);
          if (length !== null && length !== job.size) throw new BlobWriteError("mismatch");
          await store.putBlob(job.sha256, job.size, chunksOf(a.res), {
            signal: inner.signal,
            onBytes: (n) => {
              got += n;
              done += n;
              opts.onProgress(done, plan.fetchBytes);
            },
          });
          return;
        } catch (e) {
          done -= got;
          if (inner.signal.aborted) throw new JobError("cancelled");
          if (e instanceof BlobWriteError && e.code === "disk") throw new JobError("disk");
          if (e instanceof BlobWriteError && e.code === "mismatch") {
            if (mismatches++ >= 1) throw new JobError("hash-mismatch");
            continue;
          }
          code = "offline";
          retry = true;
        } finally {
          a.done();
        }
      }
      if (inner.signal.aborted) throw new JobError("cancelled");
      if (!retry || transient >= retries) throw new JobError(code);
      transient++;
      await sleep(1000 * 2 ** (transient - 1), inner.signal);
    }
  }

  const queue: (() => Promise<void>)[] = [
    ...plan.copy.map((job) => async () => {
      if (!(await copyJob(job))) {
        // Not copyable: it joins the download (its bytes were not in the announced total).
        await fetchJob(job);
      }
    }),
    ...plan.fetch.map((job) => () => fetchJob(job)),
  ];
  let next = 0;
  let fetched = 0;
  async function worker(): Promise<void> {
    while (next < queue.length && !inner.signal.aborted) {
      const index = next++;
      try {
        await queue[index]?.();
        if (index >= plan.copy.length) fetched++;
      } catch (e) {
        const code = e instanceof JobError ? e.code : "disk";
        if (code !== "cancelled" && failure === null) failure = code;
        inner.abort();
      }
    }
  }
  try {
    await Promise.all(
      Array.from({ length: Math.max(1, Math.min(opts.parallel ?? 4, queue.length)) }, worker),
    );
  } finally {
    opts.signal.removeEventListener("abort", onOuter);
  }
  if (opts.signal.aborted) return { ok: false, code: "cancelled" };
  if (failure !== null) return { ok: false, code: failure };
  return { ok: true, fetched, copied: plan.copy.length };
}
