// Runs a real `postapad serve` (the CLI built with `--features server`) for tests of the remote backend: a temporary
// data directory, `serve init` on a free loopback port, test-sized limits, one invite per vault, and the remote
// backend in Node with Node's WebSocket and the device crypto loaded from its file.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { StorageBackend } from "@postapad/core";
import type { ConformanceHarness } from "@postapad/core/storage/conformance";
import {
  connectWsDirect,
  parseServerInfo,
  type WsDirectLink,
  type WsDirectOpening,
  type WsDirectSocket,
} from "@postapad/protocol";
import { testCrypto } from "../src/share/pairing/test-support";
import {
  checkServerInfo,
  openRemoteBackend,
  redeemServerInvite,
  type RemoteDeps,
  type RemoteDevice,
} from "../src/storage/remote-backend";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** `POSTAPAD_BIN`, else `target/debug/postapad[.exe]` of the repo; `null` when neither exists. */
export function locateServerBinary(): { path: string | null; tried: string } {
  const fromEnv = process.env.POSTAPAD_BIN;
  const tried =
    fromEnv && fromEnv !== ""
      ? fromEnv
      : join(
          repoRoot,
          "target",
          "debug",
          process.platform === "win32" ? "postapad.exe" : "postapad",
        );
  return { path: existsSync(tried) ? tried : null, tried };
}

function run(bin: string, args: string[]): Promise<string> {
  return new Promise((res, rej) => {
    execFile(bin, args, { timeout: 30_000 }, (error, stdout, stderr) => {
      if (error)
        rej(new Error(`postapad ${args.slice(0, 2).join(" ")} failed: ${stderr || error.message}`));
      else res(stdout);
    });
  });
}

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => {
        res(port);
      });
    });
  });
}

/** Test limits: every case redeems an invite from one address, and the suite stores a note over 1 MiB. */
const TEST_LIMITS: readonly (readonly [string, string])[] = [
  ["# invite_attempts_per_hour = 20", "invite_attempts_per_hour = 10000"],
  ["# max_connections_per_ip = 16", "max_connections_per_ip = 1000"],
  ["# max_message_bytes = 1048576", "max_message_bytes = 67108864"],
];

export interface ServerProcess {
  readonly bin: string;
  readonly dir: string;
  readonly port: number;
  /** `ws://127.0.0.1:<port>/v1/ws` */
  readonly wsUrl: string;
  readonly publicKey: Uint8Array;
  readonly fingerprint: string;
  child: ChildProcess;
  readonly stderr: string[];
}

function spawnServe(bin: string, dir: string, stderr: string[]): Promise<ChildProcess> {
  const child = spawn(bin, ["serve", "--data", dir], { stdio: ["ignore", "ignore", "pipe"] });
  return new Promise((res, rej) => {
    let text = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr.push(chunk);
      text += chunk;
      // Printed after the socket is bound: the server accepts connections from now on.
      if (text.includes("postapad server listening")) res(child);
    });
    child.once("exit", (code) => {
      rej(new Error(`postapad serve exited with ${String(code)}: ${text}`));
    });
    child.once("error", rej);
  });
}

export async function startServer(bin: string): Promise<ServerProcess> {
  const dir = await mkdtemp(join(tmpdir(), "postapad-server-"));
  const port = await freePort();
  await run(bin, ["serve", "init", "--data", dir, "--bind", `127.0.0.1:${port}`]);
  const configPath = join(dir, "server.toml");
  let config = await readFile(configPath, "utf8");
  for (const [from, to] of TEST_LIMITS) {
    if (!config.includes(from)) throw new Error(`server.toml template changed: no "${from}"`);
    config = config.replace(from, to);
  }
  await writeFile(configPath, config);
  const stderr: string[] = [];
  const child = await spawnServe(bin, dir, stderr);
  const res = await fetch(`http://127.0.0.1:${port}/v1/info`);
  const info = parseServerInfo(await res.json());
  if (!info) throw new Error("the server's /v1/info is not understood");
  const checked = checkServerInfo(info, testCrypto());
  return {
    bin,
    dir,
    port,
    wsUrl: `ws://127.0.0.1:${port}/v1/ws`,
    publicKey: checked.publicKey,
    fingerprint: checked.fingerprint,
    child,
    stderr,
  };
}

function waitExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((res) => {
    child.once("exit", () => {
      res();
    });
    child.kill();
  });
}

/** Stops the server and starts it again on the same data and port (sessions are gone, data stays). */
export async function restartServer(server: ServerProcess): Promise<void> {
  await waitExit(server.child);
  server.child = await spawnServe(server.bin, server.dir, server.stderr);
}

export async function stopServer(server: ServerProcess): Promise<void> {
  await waitExit(server.child);
  await rm(server.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** A one-time invite for `vault` (created when new); returns the code. */
export async function createInvite(
  server: ServerProcess,
  vault: string,
  role: "owner" | "editor" | "viewer" = "owner",
): Promise<string> {
  const out = await run(server.bin, [
    "serve",
    "invite",
    "--data",
    server.dir,
    "--vault",
    vault,
    "--role",
    role,
  ]);
  const m = /Invite code: (\S+)/.exec(out);
  if (!m) throw new Error("no invite code in the output of serve invite");
  return m[1]!;
}

/** Node's WebSocket as the link's socket. */
function nodeSocket(url: string): WsDirectSocket {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const sock: WsDirectSocket = {
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: (data) => {
      ws.send(data);
    },
    close: (code, reason) => {
      ws.close(code, reason);
    },
  };
  ws.addEventListener("open", () => sock.onopen?.());
  ws.addEventListener("message", (e) => sock.onmessage?.({ data: e.data }));
  ws.addEventListener("close", (e) => sock.onclose?.({ code: e.code, reason: e.reason }));
  ws.addEventListener("error", (e) => sock.onerror?.(e));
  return sock;
}

const setTimer = (fn: () => void, ms: number): (() => void) => {
  const h = setTimeout(fn, ms);
  return () => {
    clearTimeout(h);
  };
};

export interface TestDeps extends RemoteDeps {
  /** Every link opened so far (tests close one to simulate a lost network). */
  readonly links: WsDirectLink[];
}

export function nodeDeps(server: ServerProcess): TestDeps {
  const links: WsDirectLink[] = [];
  return {
    links,
    crypto: testCrypto(),
    connect: async (opening: WsDirectOpening) => {
      const link = await connectWsDirect({
        createSocket: () => nodeSocket(server.wsUrl),
        opening,
        setTimer,
      });
      links.push(link);
      return link;
    },
    fetchInfo: async () => {
      const res = await fetch(`http://127.0.0.1:${server.port}/v1/info`);
      const info = parseServerInfo(await res.json());
      if (!info) throw new Error("not a Postapad server");
      return info;
    },
    clock: { now: () => Date.now(), setTimer },
    randomBytes: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
    random: () => Math.random(),
  };
}

export function newDevice(): RemoteDevice {
  const c = testCrypto();
  const noisePrivate = c.generatePrivateKey();
  return { noisePrivate, noisePublic: c.publicKey(noisePrivate) };
}

let vaults = 0;
export function newVaultId(): string {
  vaults++;
  return `t${process.pid}-${vaults}`;
}

/** A device that redeemed an owner invite of a new vault. */
export async function joinNewVault(
  server: ServerProcess,
  deps: RemoteDeps,
  role: "owner" | "editor" | "viewer" = "owner",
  vault: string = newVaultId(),
): Promise<{ device: RemoteDevice; vault: string }> {
  const device = newDevice();
  const code = await createInvite(server, vault, role);
  await redeemServerInvite(deps, device, {
    serverPublic: server.publicKey,
    code,
    name: "conformance",
  });
  return { device, vault };
}

/** Conformance harness: every backend is a session of the test server on its own new vault. */
export function remoteHarness(server: ServerProcess): ConformanceHarness {
  const deps = nodeDeps(server);
  const owner = new Map<StorageBackend, { device: RemoteDevice; vault: string }>();
  const open = async (who: { device: RemoteDevice; vault: string }): Promise<StorageBackend> => {
    const b = await openRemoteBackend(deps, who.device, {
      serverPublic: server.publicKey,
      vault: who.vault,
    });
    owner.set(b, who);
    return b;
  };
  return {
    async create() {
      return open(await joinNewVault(server, deps));
    },
    async peer(backend) {
      const who = owner.get(backend);
      if (!who) throw new Error("unknown backend");
      return open(who);
    },
    async reopen(backend) {
      const who = owner.get(backend);
      if (!who) throw new Error("unknown backend");
      await backend.close();
      return open(who);
    },
    async dispose(backends) {
      for (const b of backends) {
        await b.close();
        owner.delete(b);
      }
    },
  };
}

/** Why the binary cannot run the server (a build without `--features server`), or null when it can. */
export async function probeServerBinary(bin: string): Promise<string | null> {
  const dir = await mkdtemp(join(tmpdir(), "postapad-probe-"));
  try {
    await run(bin, ["serve", "init", "--data", dir, "--bind", "127.0.0.1:1"]);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
