import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";

// A local stand-in for the host that serves signed web layers (and the installer release list). It serves the
// directory that `make-test-release.mjs` wrote, records every request, and can be pointed at another release
// directory between checks. Loopback only; the desktop app accepts such a feed only when it is unpackaged.
// Like GitHub Pages it gzips text files for a client that accepts gzip, so Content-Length is then the compressed
// size while the client reads the decoded bytes.

/** Extensions GitHub Pages serves gzip-encoded (text types). */
const COMPRESSIBLE = new Set([
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".svg",
  ".txt",
  ".map",
  ".webmanifest",
  ".xml",
  ".md",
]);

export interface FakeWebHost {
  /** Feed base URL for POSTAPAD_WEB_FEED (ends with "/"). */
  readonly webFeed: string;
  /** Address for POSTAPAD_UPDATE_FEED: always answers with an empty release list. */
  readonly shellFeed: string;
  /** "METHOD path" of every request, query strings removed, in arrival order. */
  readonly requests: string[];
  /** Paths answered gzip-encoded, in arrival order. */
  readonly gzipped: string[];
  /** Serves this release directory from now on; null answers 404 to everything. */
  serve(dir: string | null): void;
  close(): Promise<void>;
}

export async function startFakeWebHost(): Promise<FakeWebHost> {
  let root: string | null = null;
  const requests: string[] = [];
  const gzipped: string[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push(`${req.method ?? ""} ${url.pathname}`);
    if (url.pathname.startsWith("/shell")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("[]");
      return;
    }
    const rel = decodeURIComponent(url.pathname.replace(/^\/web\//, ""));
    const file = root === null ? null : resolve(join(root, normalize(rel)));
    if (
      root === null ||
      !url.pathname.startsWith("/web/") ||
      file === null ||
      !file.startsWith(resolve(root) + sep) ||
      !existsSync(file) ||
      !statSync(file).isFile()
    ) {
      res.writeHead(404);
      res.end();
      return;
    }
    const bytes = readFileSync(file);
    const accepts = /\bgzip\b/i.test(String(req.headers["accept-encoding"] ?? ""));
    if (accepts && COMPRESSIBLE.has(extname(file).toLowerCase())) {
      const body = gzipSync(bytes);
      gzipped.push(url.pathname);
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-encoding": "gzip",
        "content-length": String(body.byteLength),
        "cache-control": "no-store",
        vary: "Accept-Encoding",
      });
      res.end(body);
      return;
    }
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": String(bytes.byteLength),
      "cache-control": "no-store",
    });
    res.end(bytes);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  return {
    webFeed: `http://127.0.0.1:${port}/web/`,
    shellFeed: `http://127.0.0.1:${port}/shell/releases`,
    requests,
    gzipped,
    serve(dir) {
      root = dir;
    },
    close: () =>
      new Promise<void>((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
}
