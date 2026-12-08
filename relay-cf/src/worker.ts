// Worker entry: routes WebSocket upgrades to the relay's Durable Object and wires in the wasm core.
import { RelayHost, initSync } from "../pkg/postapad_relay_cf.js";
import wasmModule from "../pkg/postapad_relay_cf_bg.wasm";
import {
  IP_HEADER,
  originAllowed,
  RelayDOBase,
  type Deps,
  type RelayEnv,
  type SocketLike,
  type StateLike,
} from "./relay-do.js";

initSync({ module: wasmModule });

declare class WebSocketPair {
  0: unknown;
  1: SocketLike;
}

const deps: Deps = {
  createHost: (config, hashes, snapshot) => new RelayHost(config, hashes, snapshot),
  now: () => Date.now(),
  newPair: () => {
    const p = new WebSocketPair();
    return { client: p[0], server: p[1] };
  },
  upgradeResponse: (client) =>
    new Response(null, { status: 101, webSocket: client } as ResponseInit),
  after: (ms, fn) => void setTimeout(fn, ms),
};

/** The Durable Object class named in wrangler.toml. */
export class RelayDO extends RelayDOBase {
  constructor(ctx: StateLike, env: RelayEnv) {
    super(ctx, env, deps);
  }
}

interface Env extends RelayEnv {
  RELAY: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
  /** Path that accepts WebSocket upgrades (default "/"). */
  RELAY_PATH?: string;
  /**
   * Origins allowed to open a socket, comma separated (a browser sends the origin of the page that
   * opens the socket). Empty or unset: any origin. A request without an Origin header (not a
   * browser) is always let through; this keeps other websites from spending a relay's free quota
   * through their visitors' browsers, it is not authentication.
   */
  RELAY_ALLOWED_ORIGINS?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname !== (env.RELAY_PATH ?? "/")) {
      return new Response("Not found", { status: 404 });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket expected", { status: 426 });
    }
    // The address only travels to the object, which reduces it to a one-way key for rate limits.
    const headers = new Headers(request.headers);
    headers.delete(IP_HEADER);
    const ip = request.headers.get("CF-Connecting-IP");
    if (ip) headers.set(IP_HEADER, ip);
    if (!originAllowed(request.headers.get("Origin"), env.RELAY_ALLOWED_ORIGINS)) {
      return new Response("Origin not allowed", { status: 403 });
    }
    // One object holds the relay: a socket can carry several rooms and the nameplate table and the
    // per-address limits are shared by all of them, so the rules need one state machine. What the
    // object writes to storage is kept small and batched (see relay-do.ts), so this stays inside
    // the free plan's daily write allowance.
    const stub = env.RELAY.get(env.RELAY.idFromName("relay"));
    return stub.fetch(new Request(request, { headers }));
  },
};
