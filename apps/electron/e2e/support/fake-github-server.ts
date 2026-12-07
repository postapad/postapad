// A loopback HTTP server over the git-sync package's in-memory fake GitHub. The desktop app under test sends its
// GitHub requests here (POSTAPAD_GITHUB_API), so no scenario reaches the real API.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { FakeGitHub } from "../../../../packages/git-sync/test/support/fake-github";

export interface FakeGitHubServer {
  readonly fake: FakeGitHub;
  readonly origin: string;
  /** Holds the next request whose `METHOD path` contains `match` until `release()`; resolves when it arrived. */
  holdNext(match: string): { arrived: Promise<void>; release: () => void };
  /** `METHOD path status` of every answered request. */
  readonly log: string[];
  close(): Promise<void>;
}

export async function startFakeGitHub(fake: FakeGitHub): Promise<FakeGitHubServer> {
  const log: string[] = [];
  let hold: { match: string; arrived: () => void; gate: Promise<void> } | null = null;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const method = req.method ?? "GET";
        const route = `${method} ${req.url ?? ""}`;
        if (hold !== null && route.includes(hold.match)) {
          const h = hold;
          hold = null;
          h.arrived();
          await h.gate;
        }
        const body = Buffer.concat(chunks).toString("utf8");
        const headers: Record<string, string> = {};
        if (typeof req.headers.authorization === "string")
          headers.Authorization = req.headers.authorization;
        const reply = await fake.fetch(`https://api.github.com${req.url ?? ""}`, {
          method,
          headers,
          ...(body === "" ? {} : { body }),
        });
        const text = await reply.text();
        log.push(`${method} ${req.url ?? ""} ${String(reply.status)}`);
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(text);
      })();
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  return {
    fake,
    log,
    origin: `http://127.0.0.1:${String(port)}`,
    holdNext(match) {
      let release = (): void => undefined;
      let arrived = (): void => undefined;
      const gate = new Promise<void>((r) => (release = r));
      const arrivedP = new Promise<void>((r) => (arrived = r));
      hold = { match, arrived, gate };
      return { arrived: arrivedP, release };
    },
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}
