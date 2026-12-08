#!/usr/bin/env node
// Builds and runs the real native relay as a "logging relay" for end-to-end tests: the build has the
// `test-log-all` feature, so the relay appends every frame it receives or sends to a file. Tests read that file
// afterwards and check that nothing readable went through (see apps/web/e2e/share-relay.spec.ts).
//
//   node scripts/e2e/relay.mjs [--port 6173] [--log FILE] [--no-build] [--with-chaos]
//     --with-chaos also builds the `postapad` CLI into the same target dir, so tests can start
//     `postapad chaos-proxy` between browsers and the relay (apps/web/e2e/share-chaos.spec.ts).
//     builds, starts the relay on 127.0.0.1, waits for /healthz, prints "relay ready <ws url> log=<file>",
//     and runs until SIGINT/SIGTERM (or until stdin closes when started with --stop-on-stdin-end).
//     --port 0 (the default) picks a free port. The log file is emptied at start.
//
// The binary is built into target/e2e-relay so it never replaces the normal debug binary. Never use this
// build for real users: it writes every frame to disk.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TARGET = join(ROOT, "target", "e2e-relay");
const BIN = join(
  TARGET,
  "debug",
  process.platform === "win32" ? "postapad-relay.exe" : "postapad-relay",
);

/** Builds the relay with frame logging. Throws when cargo fails. */
export function buildRelay() {
  const r = spawnSync(
    "cargo",
    [
      "build",
      "-p",
      "postapad-relay-native",
      "--locked",
      "--features",
      "test-log-all",
      "--target-dir",
      TARGET,
    ],
    { cwd: ROOT, stdio: "inherit" },
  );
  if (r.status !== 0) throw new Error(`cargo build failed (${r.status})`);
}

/** Builds the `postapad` CLI (it has the `chaos-proxy` subcommand). Throws when cargo fails. */
export function buildChaosProxy() {
  const r = spawnSync(
    "cargo",
    ["build", "-p", "postapad-cli", "--locked", "--target-dir", TARGET],
    { cwd: ROOT, stdio: "inherit" },
  );
  if (r.status !== 0) throw new Error(`cargo build (postapad-cli) failed (${r.status})`);
}

/** A free loopback TCP port. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function healthy(port) {
  return new Promise((resolve) => {
    const req = get({ host: "127.0.0.1", port, path: "/healthz", timeout: 1000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

/**
 * Starts the relay (build it first with {@link buildRelay}). Resolves when /healthz answers.
 * @param {{ port?: number, log?: string }} [o]
 * @returns {Promise<{ url: string, port: number, log: string, stop(): Promise<void> }>}
 */
export async function startRelay(o = {}) {
  const port = o.port ? o.port : await freePort();
  const dir = mkdtempSync(join(tmpdir(), "postapad-relay-e2e-"));
  const log = o.log ?? join(dir, "frames.log");
  mkdirSync(join(log, ".."), { recursive: true });
  writeFileSync(log, "");
  const config = join(dir, "relay.toml");
  // Public auth, any origin, the forwarder on, and limits wide enough for every browser context of a run on one address (the per-address caps of a public relay would count them as one client).
  writeFileSync(
    config,
    [
      `bind = "127.0.0.1:${port}"`,
      "",
      "[forward]",
      "enabled = true",
      "",
      "[limits]",
      "max_sockets_per_ip = 64",
      "allocate_per_min = 600",
      "allocate_total_per_min = 6000",
      "joins_per_min = 600",
      "max_seats_per_ip = 4096",
      "max_pairing_seats_per_ip = 1024",
      "max_nameplates_per_ip = 1024",
      "max_nameplates_per_conn = 64",
      "",
      "[log]",
      'level = "warn"',
      `log_all_file = ${JSON.stringify(log)}`,
      "",
    ].join("\n"),
  );
  const child = spawn(BIN, ["--config", config], { stdio: ["ignore", "inherit", "inherit"] });
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (exited) throw new Error("the relay exited before it became healthy");
    if (await healthy(port)) break;
    if (Date.now() > deadline) {
      child.kill();
      throw new Error("the relay did not become healthy in 20 s");
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    url: `ws://127.0.0.1:${port}/`,
    port,
    log,
    async stop() {
      if (!exited) {
        const done = new Promise((r) => child.once("exit", r));
        child.kill("SIGTERM");
        const t = setTimeout(() => child.kill("SIGKILL"), 5000);
        await done;
        clearTimeout(t);
      }
      rmSync(config, { force: true });
    },
  };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (!process.argv.includes("--no-build")) {
    buildRelay();
    if (process.argv.includes("--with-chaos")) buildChaosProxy();
  }
  const relay = await startRelay({
    port: Number(arg("--port") ?? 0),
    log: arg("--log"),
  });
  console.log(`relay ready ${relay.url} log=${relay.log}`);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await relay.stop();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  if (process.argv.includes("--stop-on-stdin-end")) {
    process.stdin.resume();
    process.stdin.on("end", stop);
  }
}
