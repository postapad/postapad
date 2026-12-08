// JS <-> Rust convergence under chaos: the Rust note hub (crates/postapad-sync, example `chaos_hub`) behind
// `postapad chaos-proxy`, driven by TypeScript clients (packages/sync/test/chaos-client.ts) over real
// WebSockets. The proxy drops, duplicates, reorders, delays and cuts WebSocket messages on a seeded schedule; the
// clients edit, a takeover and a role change happen mid-run, and every client must end up equal to the hub.
//
//   node scripts/e2e/sync-chaos.mjs [--seeds N] [--first S] [--seed S] [--clients N] [--active-ms MS]
//                                   [--profile short|flaky|standard] [--settle-ms MS] [--long]
//                                   [--bin PATH] [--hub PATH]
//
// Defaults are the short CI run (4 seeds, 3 clients, 3 s of typing, profile "short"). --long is the local run
// (40 seeds, 4 clients, 20 s of typing, profile "standard"). Environment: POSTAPAD_CHAOS_E2E_SEEDS (same as
// --seeds), POSTAPAD_BIN (postapad CLI), POSTAPAD_CHAOS_HUB (the chaos_hub example binary). Without them both are
// built with cargo first.
//
// The proxy's fault schedule is seeded; thread and socket timing is not, so unlike the in-process suites a seed
// reproduces the faults but not every interleaving. A failing seed prints its replay command.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { resolveCliBin } from "../lib/cli-bin.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function parseArgs(argv, env) {
  const o = {
    seeds: Number(env.POSTAPAD_CHAOS_E2E_SEEDS || 4),
    first: 1,
    clients: 3,
    activeMs: 3000,
    settleMs: 30000,
    profile: "short",
    bin: undefined,
    hub: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = () => argv[++i];
    if (a === "--seeds") o.seeds = Number(v());
    else if (a === "--first") o.first = Number(v());
    else if (a === "--seed") {
      o.first = Number(v());
      o.seeds = 1;
    } else if (a === "--clients") o.clients = Number(v());
    else if (a === "--active-ms") o.activeMs = Number(v());
    else if (a === "--settle-ms") o.settleMs = Number(v());
    else if (a === "--profile") o.profile = v();
    else if (a === "--bin") o.bin = v();
    else if (a === "--hub") o.hub = v();
    else if (a === "--long") {
      o.seeds = 40;
      o.clients = 4;
      o.activeMs = 20000;
      o.profile = "standard";
    } else throw new Error(`unknown argument ${a}`);
  }
  if (!(o.clients >= 2 && o.clients <= 5)) throw new Error("--clients is 2 to 5");
  return o;
}

/** Proxy fault profiles (the JSON format of `postapad chaos-proxy --config`). */
const PROFILES = {
  // Heavy per-message faults with short cuts: a few seconds are enough to meet every fault.
  short: {
    base: "clean",
    name: "short",
    latency_ms: [1, 40],
    jitter_ms: 10,
    loss: 0.05,
    dup: 0.03,
    reorder: 0.05,
    reorder_extra_ms: [10, 120],
    disconnect_every_ms: [1500, 3000],
    disconnect_for_ms: [100, 500],
  },
};

// ---- seeded dice (the same two calls the TypeScript clients make) ----

function dice(seed) {
  let a = (seed * 2654435761) >>> 0 || 1;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    chance: (p) => next() < p,
    range: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
  };
}

// ---- the hub process and its stdio framing ----

const OP = {
  connect: 1,
  disconnect: 2,
  sync: 3,
  policy: 4,
  mode: 5,
  blocked: 6,
  role: 7,
  query: 8,
  state: 9,
};
const ROLE = { owner: 0, editor: 1, viewer: 2 };

function frameOut(op, peer, payload = new Uint8Array(0)) {
  const b = Buffer.alloc(9 + payload.length);
  b[0] = op;
  b.writeUInt32BE(peer, 1);
  b.writeUInt32BE(payload.length, 5);
  b.set(payload, 9);
  return b;
}

function startHub(hubBin, onMessage) {
  const child = spawn(hubBin, [], { stdio: ["pipe", "pipe", "inherit"] });
  let buf = Buffer.alloc(0);
  child.stdout.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 9) return;
      const len = buf.readUInt32BE(5);
      if (buf.length < 9 + len) return;
      onMessage(buf[0], buf.readUInt32BE(1), new Uint8Array(buf.subarray(9, 9 + len)));
      buf = buf.subarray(9 + len);
    }
  });
  child.stdin.on("error", () => {});
  return {
    send: (op, peer, payload) => child.stdin.write(frameOut(op, peer, payload)),
    stop: () => child.kill(),
  };
}

// ---- a minimal WebSocket server (binary messages only) bridging sockets to the hub ----

function wsFrame(payload) {
  const n = payload.length;
  const head =
    n < 126 ? Buffer.from([0x82, n]) : n < 65536 ? Buffer.from([0x82, 126, n >> 8, n & 255]) : null;
  if (!head) throw new Error("message too large for the test server");
  return Buffer.concat([head, Buffer.from(payload)]);
}

/** Splits masked client frames out of `buf`; returns [messages, rest]. Text and binary alike are delivered. */
function parseClientFrames(buf, partial) {
  const out = [];
  let pos = 0;
  for (;;) {
    if (buf.length - pos < 2) break;
    const b0 = buf[pos];
    const b1 = buf[pos + 1];
    let len = b1 & 0x7f;
    let at = pos + 2;
    if (len === 126) {
      if (buf.length - at < 2) break;
      len = buf.readUInt16BE(at);
      at += 2;
    } else if (len === 127) {
      if (buf.length - at < 8) break;
      len = Number(buf.readBigUInt64BE(at));
      at += 8;
    }
    const masked = (b1 & 0x80) !== 0;
    if (buf.length - at < len + (masked ? 4 : 0)) break;
    const mask = masked ? buf.subarray(at, at + 4) : null;
    if (masked) at += 4;
    const data = Buffer.from(buf.subarray(at, at + len));
    if (mask) for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
    pos = at + len;
    const op = b0 & 0x0f;
    if (op === 0 || op === 1 || op === 2) {
      partial.chunks.push(data);
      if (b0 & 0x80) {
        out.push({ op: "data", data: Buffer.concat(partial.chunks) });
        partial.chunks = [];
      }
    } else if (op === 8) out.push({ op: "close" });
    else if (op === 9) out.push({ op: "ping", data });
  }
  return [out, buf.subarray(pos)];
}

async function startBridge(hubBin, roles) {
  const sockets = new Map(); // peer -> socket
  let pendingState = null;
  const hub = startHub(hubBin, (op, peer, payload) => {
    if (op === OP.state) {
      pendingState?.(payload);
      pendingState = null;
    } else if (op === OP.sync || op === OP.policy) {
      const s = sockets.get(peer);
      if (s && !s.destroyed) {
        const tag = op === OP.sync ? 0 : 1;
        const msg = new Uint8Array(payload.length + 1);
        msg[0] = tag;
        msg.set(payload, 1);
        s.write(wsFrame(msg));
      }
    }
  });
  const server = createServer();
  server.on("upgrade", (req, socket) => {
    const m = /^\/peer\/(\d+)/.exec(req.url ?? "");
    const key = req.headers["sec-websocket-key"];
    if (!m || typeof key !== "string") {
      socket.destroy();
      return;
    }
    const peer = Number(m[1]);
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.get(peer)?.destroy();
    sockets.set(peer, socket);
    hub.send(OP.connect, peer, Uint8Array.of(ROLE[roles.get(peer) ?? "editor"]));
    let buf = Buffer.alloc(0);
    const partial = { chunks: [] };
    socket.on("data", (chunk) => {
      const [msgs, rest] = parseClientFrames(Buffer.concat([buf, chunk]), partial);
      buf = rest;
      for (const msg of msgs) {
        if (msg.op === "ping")
          socket.write(Buffer.concat([Buffer.from([0x8a, msg.data.length]), msg.data]));
        else if (msg.op === "close") socket.end(Buffer.from([0x88, 0]));
        else if (msg.data.length >= 1) {
          const tag = msg.data[0];
          const body = new Uint8Array(msg.data.subarray(1));
          if (tag === 0) hub.send(OP.sync, peer, body);
          else if (tag === 1) hub.send(OP.policy, peer, body);
        }
      }
    });
    const gone = () => {
      if (sockets.get(peer) === socket) {
        sockets.delete(peer);
        hub.send(OP.disconnect, peer);
      }
    };
    socket.on("close", gone);
    socket.on("error", () => {});
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: server.address().port,
    hub,
    state: () =>
      new Promise((resolve) => {
        pendingState = resolve;
        hub.send(OP.query, 0);
      }),
    setRole(peer, role) {
      roles.set(peer, role);
      hub.send(OP.role, peer, Uint8Array.of(ROLE[role]));
    },
    stop() {
      for (const s of sockets.values()) s.destroy();
      server.close();
      hub.stop();
    },
  };
}

// ---- the chaos proxy process ----

function startProxy(bin, upstreamPort, seed, profileName, dir) {
  const args = [
    "chaos-proxy",
    "--listen",
    "127.0.0.1:0",
    "--upstream",
    `ws://127.0.0.1:${upstreamPort}`,
    "--seed",
    String(seed),
  ];
  if (PROFILES[profileName]) {
    const file = join(dir, `profile-${profileName}.json`);
    writeFileSync(file, JSON.stringify(PROFILES[profileName]));
    args.push("--config", file);
  } else args.push("--profile", profileName);
  const child = spawn(bin, args, { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    let text = "";
    child.stdout.on("data", (c) => {
      text += c;
      const m = /listening on 127\.0\.0\.1:(\d+)/.exec(text);
      if (m) resolve({ port: Number(m[1]), stop: () => child.kill() });
    });
    child.on("exit", (code) => reject(new Error(`chaos-proxy exited early (${code})`)));
  });
}

// ---- one seed ----

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A WireLink over a global WebSocket. */
function wsLink(url) {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const bytesL = new Set();
  const closeL = new Set();
  let open = false;
  let closed = false;
  const link = {
    send(b) {
      if (open && !closed) ws.send(b);
    },
    onBytes(l) {
      bytesL.add(l);
      return () => bytesL.delete(l);
    },
    onClose(l) {
      closeL.add(l);
      return () => closeL.delete(l);
    },
    close() {
      ws.close();
    },
  };
  const end = (reason) => {
    if (closed) return;
    closed = true;
    for (const l of [...closeL]) l(reason);
  };
  ws.addEventListener("message", (e) => {
    const b = new Uint8Array(e.data);
    for (const l of [...bytesL]) l(b);
  });
  ws.addEventListener("close", () => end("closed"));
  ws.addEventListener("error", () => end("error"));
  const opened = new Promise((resolve) => {
    ws.addEventListener("open", () => {
      open = true;
      resolve(true);
    });
    ws.addEventListener("close", () => resolve(false));
  });
  return { link, opened };
}

async function runSeed(seed, o, lib, bins, dir) {
  const { SyncClient, materialize, Y } = lib;
  const rnd = dice(seed);
  const roles = new Map();
  for (let i = 0; i < o.clients; i++) roles.set(i + 2, i === 0 ? "owner" : "editor");
  const bridge = await startBridge(bins.hub, roles);
  const proxy = await startProxy(bins.cli, bridge.port, seed, o.profile, dir);
  let nextId = 10_000;
  const NOTE = "01JF0000000000000000000001";
  const clients = [];
  let stopped = false;
  let typing = true;
  for (let i = 0; i < o.clients; i++) {
    const peer = i + 2;
    const client = new SyncClient({
      noteId: NOTE,
      nextClientId: () => nextId++,
      onAsk: (requestId) => {
        const accept = rnd.chance(0.7);
        setTimeout(() => client.answerTakeover(requestId, accept), rnd.range(50, 400));
      },
    });
    clients.push({ client, peer });
    // Connect, and again whenever the link ends (a cut or a refused connection while the proxy link is down).
    (async () => {
      while (!stopped) {
        const { link, opened } = wsLink(`ws://127.0.0.1:${proxy.port}/peer/${peer}`);
        const ok = await opened;
        if (ok && !stopped) {
          const ended = new Promise((r) => link.onClose(r));
          client.attach(link);
          await ended;
        }
        await sleep(100);
      }
    })();
    const loop = async () => {
      while (!stopped) {
        await sleep(rnd.range(60, 220));
        if (typing) client.edit(rnd, rnd.chance(0.03));
      }
    };
    loop();
    (async () => {
      while (!stopped) {
        await sleep(300);
        client.resync();
      }
    })();
  }

  // Mid-run chaos: an exclusive session with a takeover request, and a role change.
  const third = o.activeMs / 3;
  const script = (async () => {
    await sleep(third / 2);
    bridge.hub.send(OP.mode, 0, Uint8Array.of(1));
    await sleep(third / 2);
    clients[o.clients - 1].client.requestTakeover("r0");
    await sleep(third / 2);
    bridge.setRole(clients[1].peer, "viewer");
    await sleep(third / 2);
    bridge.setRole(clients[1].peer, "editor");
    await sleep(third / 2);
    bridge.hub.send(OP.mode, 0, Uint8Array.of(0));
  })();

  await sleep(o.activeMs);
  await script;
  typing = false;

  // Settle: every client equals the hub, twice in a row.
  const started = Date.now();
  let good = 0;
  let verdict = `no convergence within ${o.settleMs} ms`;
  while (Date.now() - started < o.settleMs) {
    await sleep(250);
    const hubDoc = new Y.Doc();
    Y.applyUpdate(hubDoc, await bridge.state());
    const text = materialize(hubDoc);
    const sv = Y.encodeStateVector(hubDoc);
    const same = clients.every(
      ({ client }) =>
        client.synced &&
        materialize(client.doc) === text &&
        Buffer.from(Y.encodeStateVector(client.doc)).equals(Buffer.from(sv)),
    );
    good = same ? good + 1 : 0;
    if (good >= 3) {
      verdict = "";
      break;
    }
    if (Date.now() - started > o.settleMs - 1) {
      verdict +=
        `\n  hub: ${JSON.stringify(text)}\n` +
        clients
          .map((c, i) => `  client ${i}: ${JSON.stringify(materialize(c.client.doc))}`)
          .join("\n");
    }
  }
  const edits = clients.reduce((n, c) => n + c.client.edits, 0);
  const rebuilds = clients.reduce((n, c) => n + c.client.rebuilds, 0);
  stopped = true;
  proxy.stop();
  bridge.stop();
  return { ok: verdict === "", verdict, edits, rebuilds };
}

async function main() {
  const o = parseArgs(process.argv.slice(2), process.env);
  const cli = resolveCliBin({ explicit: o.bin, root: ROOT });
  let hubBin = o.hub ?? process.env.POSTAPAD_CHAOS_HUB;
  if (!hubBin) {
    console.log(
      "chaos_hub: building with cargo build -p postapad-sync --example chaos_hub --locked",
    );
    const r = spawnSync(
      "cargo",
      ["build", "-p", "postapad-sync", "--example", "chaos_hub", "--locked"],
      {
        cwd: ROOT,
        stdio: "inherit",
      },
    );
    if (r.status !== 0) throw new Error("cargo build of the chaos_hub example failed");
    hubBin = join(
      ROOT,
      "target",
      "debug",
      "examples",
      process.platform === "win32" ? "chaos_hub.exe" : "chaos_hub",
    );
  }
  if (!existsSync(hubBin)) throw new Error(`chaos_hub not found at ${hubBin}`);

  const dir = mkdtempSync(join(tmpdir(), "postapad-sync-chaos-"));
  try {
    const out = join(dir, "chaos-lib.mjs");
    await build({
      entryPoints: [join(ROOT, "packages/sync/test/chaos-entry.ts")],
      bundle: true,
      format: "esm",
      platform: "node",
      outfile: out,
      logLevel: "warning",
    });
    const lib = await import(pathToFileURL(out).href);
    const failures = [];
    for (let i = 0; i < o.seeds; i++) {
      const seed = o.first + i;
      const t0 = Date.now();
      let r;
      try {
        r = await runSeed(seed, o, lib, { cli, hub: hubBin }, dir);
      } catch (e) {
        r = { ok: false, verdict: String(e?.stack ?? e), edits: 0, rebuilds: 0 };
      }
      const ms = Date.now() - t0;
      console.log(
        `seed ${seed}: ${r.ok ? "ok" : "FAILED"} (${r.edits} edits, ${r.rebuilds} restarts, ${ms} ms)`,
      );
      if (!r.ok) {
        failures.push(seed);
        console.log(`  ${r.verdict}`);
        console.log(
          `  replay: node scripts/e2e/sync-chaos.mjs --seed ${seed} --clients ${o.clients} --active-ms ${o.activeMs} --profile ${o.profile}`,
        );
      }
    }
    if (failures.length > 0) {
      console.error(`${failures.length} of ${o.seeds} seeds failed: ${failures.join(", ")}`);
      process.exitCode = 1;
    } else console.log(`all ${o.seeds} seeds converged`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (e) => {
    console.error(e.message ?? e);
    process.exit(1);
  },
);
