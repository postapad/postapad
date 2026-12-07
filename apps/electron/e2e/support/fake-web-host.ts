import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, normalize, resolve, sep } from "node:path";

// A local stand-in for the host that serves signed web layers (and the installer release list). It serves the
// directory that `make-test-release.mjs` wrote, records every request, and can be pointed at another release
// directory between checks. Loopback only; the desktop app accepts such a feed only when it is unpackaged.

export interface FakeWebHost {
  /** Feed base URL for POSTAPAD_WEB_FEED (ends with "/"). */
  readonly webFeed: string;
  /** Address for POSTAPAD_UPDATE_FEED: always answers with an empty release list. */
  readonly shellFeed: string;
  /** "METHOD path" of every request, query strings removed, in arrival order. */
  readonly requests: string[];
  /** Serves this release directory from now on; null answers 404 to everything. */
  serve(dir: string | null): void;
  close(): Promise<void>;
}

export async function startFakeWebHost(): Promise<FakeWebHost> {
  let root: string | null = null;
  const requests: string[] = [];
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
