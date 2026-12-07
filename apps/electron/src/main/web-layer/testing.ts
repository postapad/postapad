// Test support for the web-layer modules (imported by *.test.ts only): throwaway ed25519 keys, signed releases, a
// fake feed and temporary folders. Never bundled: nothing in the app imports this file.
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { keyIdOf, type WebKey } from "./keys";
import type { FetchResponse, WebFetch } from "./download";

export const sha = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex");

export const SHELL_CSP = "default-src 'self'";
export const SHELL_CSP_SHA = sha(SHELL_CSP);

export interface TestKey {
  readonly privateKey: KeyObject;
  readonly web: WebKey;
}

export function makeKey(role: WebKey["role"] = "active"): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  return { privateKey, web: { id: keyIdOf(publicKey), spki, role } };
}

export function signBytes(bytes: Uint8Array, key: TestKey): Buffer {
  const sig = sign(null, bytes, key.privateKey).toString("base64");
  return Buffer.from(JSON.stringify({ v: 1, alg: "ed25519", keyId: key.web.id, sig }));
}

export interface TestRelease {
  readonly id: string;
  readonly version: string;
  readonly manifestBytes: Buffer;
  readonly sigBytes: Buffer;
  readonly files: Readonly<Record<string, Buffer>>;
}

export interface ReleaseOptions {
  version?: string;
  commit?: string;
  files?: Record<string, string | Buffer>;
  minShell?: number;
  cspSha256?: string;
  notes?: { version: string; en: string; ko: string }[];
  /** Overrides applied to the manifest object before serialisation. */
  patch?: Record<string, unknown>;
}

export function makeManifest(opts: ReleaseOptions = {}): {
  json: Record<string, unknown>;
  files: Record<string, Buffer>;
} {
  const version = opts.version ?? "1.1.0";
  const files: Record<string, Buffer> = {};
  for (const [p, c] of Object.entries(
    opts.files ?? {
      "index.html": "<!doctype html><p>app " + version,
      "assets/app.js": "console.log(1)",
    },
  ))
    files[p] = Buffer.isBuffer(c) ? c : Buffer.from(c);
  const listing: Record<string, { sha256: string; size: number }> = {};
  for (const [p, b] of Object.entries(files)) listing[p] = { sha256: sha(b), size: b.byteLength };
  const json: Record<string, unknown> = {
    schema: 2,
    app: "postapad",
    version,
    commit: opts.commit ?? sha(version).slice(0, 40),
    built: "2026-12-06T10:00:00Z",
    size: Object.values(files).reduce((n, b) => n + b.byteLength, 0),
    minShell: opts.minShell ?? 4,
    shellApi: 4,
    cspSha256: opts.cspSha256 ?? SHELL_CSP_SHA,
    files: listing,
    notes: opts.notes ?? [{ version, en: "New " + version, ko: "새 " + version }],
    ...opts.patch,
  };
  return { json, files };
}

export function makeRelease(key: TestKey, opts: ReleaseOptions = {}): TestRelease {
  const { json, files } = makeManifest(opts);
  const manifestBytes = Buffer.from(JSON.stringify(json, null, 2) + "\n");
  const commit = json.commit as string;
  const version = json.version as string;
  return {
    id: `${version}+${commit.slice(0, 12)}`,
    version,
    manifestBytes,
    sigBytes: signBytes(manifestBytes, key),
    files,
  };
}

export const FEED = "https://postapad.isaack.dev/";

export interface FakeRoute {
  status?: number;
  body?: Uint8Array;
  /** Chunks of the body (default one chunk). */
  chunks?: Uint8Array[];
  /** Throw a network error instead of answering. */
  fail?: boolean;
  /** Never answer until aborted. */
  hang?: boolean;
  contentLength?: boolean;
  /** Response headers as sent (they win over `contentLength`), e.g. a Content-Encoding with the encoded length. */
  headers?: Record<string, string>;
}

/** A fake feed: `routes` maps a path (no query) to a route or a list of routes used in turn (last one repeats). */
export function fakeFeed(
  routes: Record<string, FakeRoute | FakeRoute[]>,
  onRequest?: (path: string) => void,
): {
  fetch: WebFetch;
  requests: string[];
  cancelled: string[];
  /** Body chunks handed out per path. */
  reads: Map<string, number>;
} {
  const requests: string[] = [];
  const cancelled: string[] = [];
  const reads = new Map<string, number>();
  const counts = new Map<string, number>();
  const fetch: WebFetch = (url, init) => {
    requests.push(url);
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname.slice(1));
    const entry = routes[path];
    const n = counts.get(path) ?? 0;
    counts.set(path, n + 1);
    onRequest?.(path);
    const route: FakeRoute = Array.isArray(entry)
      ? (entry[Math.min(n, entry.length - 1)] ?? { status: 404 })
      : (entry ?? { status: 404 });
    if (route.hang)
      return new Promise((_, reject) => {
        if (init.signal.aborted) reject(new Error("aborted"));
        init.signal.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });
    if (route.fail) return Promise.reject(new TypeError("fetch failed"));
    const chunks = route.chunks ?? (route.body ? [route.body] : []);
    const total = chunks.reduce((s, c) => s + c.byteLength, 0);
    let i = 0;
    const res: FetchResponse = {
      status: route.status ?? 200,
      headers: {
        get: (name) => {
          const lower = name.toLowerCase();
          for (const [k, v] of Object.entries(route.headers ?? {}))
            if (k.toLowerCase() === lower) return v;
          return lower === "content-length" && route.contentLength ? String(total) : null;
        },
      },
      body: {
        getReader: () => ({
          read: () => {
            if (init.signal.aborted) return Promise.reject(new Error("aborted"));
            const value = chunks[i++];
            if (value) reads.set(path, (reads.get(path) ?? 0) + 1);
            return Promise.resolve(value ? { done: false, value } : { done: true });
          },
          cancel: () => {
            cancelled.push(path);
            return Promise.resolve();
          },
        }),
      },
    };
    return Promise.resolve(res);
  };
  return { fetch, requests, cancelled, reads };
}

/** Routes serving a release: manifest, signature and every file. */
export function releaseRoutes(r: TestRelease): Record<string, FakeRoute | FakeRoute[]> {
  const routes: Record<string, FakeRoute | FakeRoute[]> = {
    "release.json": { body: r.manifestBytes },
    "release.json.sig": { body: r.sigBytes },
  };
  for (const [p, b] of Object.entries(r.files)) routes[p] = { body: b };
  return routes;
}

/**
 * The same routes as a host that gzips them (GitHub Pages does for text files): fetch hands over the decoded body,
 * while Content-Length counts the compressed bytes and Content-Encoding says gzip.
 */
export function gzipRoutes(
  routes: Record<string, FakeRoute | FakeRoute[]>,
): Record<string, FakeRoute | FakeRoute[]> {
  const gz = (r: FakeRoute): FakeRoute => {
    if (!r.body) return r;
    return {
      ...r,
      headers: {
        "content-encoding": "gzip",
        "content-length": String(gzipSync(r.body).byteLength),
        ...r.headers,
      },
    };
  };
  return Object.fromEntries(
    Object.entries(routes).map(([p, r]) => [p, Array.isArray(r) ? r.map(gz) : gz(r)]),
  );
}

export async function tempDir(): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const path = await mkdtemp(join(tmpdir(), "pp-web-layer-"));
  return { path, cleanup: () => rm(path, { recursive: true, force: true }) };
}

/** Writes an embedded layer like prepare-web.mjs: the files, files.json and release.json. */
export async function writeEmbedded(
  root: string,
  version: string,
  files: Record<string, string | Buffer>,
): Promise<void> {
  const list: { path: string; sha256: string }[] = [];
  for (const [p, c] of Object.entries(files)) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
    await mkdir(dirname(join(root, p)), { recursive: true });
    await writeFile(join(root, p), b);
    list.push({ path: p, sha256: sha(b) });
  }
  const rel = Buffer.from(JSON.stringify({ version, notes: [] }));
  await writeFile(join(root, "release.json"), rel);
  list.push({ path: "release.json", sha256: sha(rel) });
  await writeFile(join(root, "files.json"), JSON.stringify(list));
}

export const noSleep = (): Promise<void> => Promise.resolve();
