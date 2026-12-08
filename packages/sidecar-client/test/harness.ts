// Conformance harness: every backend is a real sidecar process on a temp folder.

import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { StorageBackend } from "@postapad/core";
import type { ConformanceHarness } from "@postapad/core/storage/conformance";
import {
  SidecarBackend,
  SidecarLink,
  type HelloResult,
  type LedgerMemo,
  type LedgerMemory,
} from "../src/index";
import { NodeStdioTransport } from "./node-transport";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** `POSTAPAD_BIN`, else `target/debug/postapad[.exe]` of the repo; `null` when neither exists. */
export function locateBinary(): { path: string | null; tried: string } {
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

export interface SidecarProcess {
  readonly dir: string;
  readonly transport: NodeStdioTransport;
  readonly link: SidecarLink;
  readonly hello: HelloResult;
  readonly backends: Set<SidecarBackend>;
  nextConn: number;
}

export async function startSidecar(
  bin: string,
  dir: string,
  create: boolean,
): Promise<SidecarProcess> {
  const transport = new NodeStdioTransport(bin, [
    "sidecar",
    "--vault",
    dir,
    ...(create ? ["--create"] : []),
  ]);
  const link = new SidecarLink(transport);
  const hello = await link.hostRequest("$hello", {
    client: "postapad-test/0.0.0",
    accept: { min: 1, max: 1 },
  });
  return { dir, transport, link, hello, backends: new Set(), nextConn: 1 };
}

/** The device's memory of its ledger per vault folder (the app keeps it in its settings); outlives the process. */
const ledgerMemos = new Map<string, LedgerMemo>();
const ledgerMemoryOf = (dir: string): LedgerMemory => ({
  load: () => ledgerMemos.get(dir) ?? null,
  save: (memo) => {
    ledgerMemos.set(dir, memo);
  },
});

export async function openConnection(proc: SidecarProcess): Promise<SidecarBackend> {
  const conn = proc.nextConn++;
  await proc.link.hostRequest("$open", { conn });
  const backend = new SidecarBackend(proc.link, conn, proc.hello, {
    ledgerMemory: ledgerMemoryOf(proc.dir),
    onClose: async () => {
      await proc.link.hostRequest("$close", { conn }).catch(() => undefined);
    },
  });
  proc.backends.add(backend);
  return backend;
}

/** Closes every connection, closes stdin and waits for the process; returns its exit code. */
export async function stopSidecar(proc: SidecarProcess): Promise<number | null> {
  for (const b of proc.backends) await b.close();
  proc.transport.closeStdin();
  // Not a correctness deadline: only keeps a hung process from hanging the test run.
  const guard = setTimeout(() => proc.transport.child.kill(), 15_000);
  try {
    return await proc.transport.exited;
  } finally {
    clearTimeout(guard);
    proc.link.dispose();
  }
}

export function sidecarHarness(bin: string): ConformanceHarness {
  const owner = new Map<StorageBackend, SidecarProcess>();
  const dirs = new Set<string>();

  const track = (proc: SidecarProcess, backend: SidecarBackend): SidecarBackend => {
    owner.set(backend, proc);
    return backend;
  };

  return {
    async create() {
      const dir = await mkdtemp(join(tmpdir(), "postapad-vault-"));
      dirs.add(dir);
      const proc = await startSidecar(bin, dir, true);
      return track(proc, await openConnection(proc));
    },
    async peer(backend) {
      const proc = owner.get(backend);
      if (!proc) throw new Error("unknown backend");
      return track(proc, await openConnection(proc));
    },
    async reopen(backend) {
      const proc = owner.get(backend);
      if (!proc) throw new Error("unknown backend");
      const code = await stopSidecar(proc);
      if (code !== 0)
        throw new Error(
          `the sidecar exited with ${String(code)}\n${proc.transport.stderr.join("")}`,
        );
      const next = await startSidecar(bin, proc.dir, false);
      return track(next, await openConnection(next));
    },
    async dispose(backends) {
      const procs = new Set<SidecarProcess>();
      for (const b of backends) {
        const p = owner.get(b);
        if (p) procs.add(p);
      }
      for (const p of procs) await stopSidecar(p);
      for (const dir of dirs) {
        ledgerMemos.delete(dir);
        await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
      dirs.clear();
      for (const b of backends) owner.delete(b);
    },
  };
}

/**
 * Starts the binary once and makes one storage call. Returns why the binary cannot serve the suite (for
 * example a build whose sidecar has no vault engine yet), or `null` when it can.
 */
export async function probeEngine(bin: string): Promise<string | null> {
  const dir = await mkdtemp(join(tmpdir(), "postapad-probe-"));
  try {
    const proc = await startSidecar(bin, dir, true);
    try {
      await (await openConnection(proc)).list();
      return null;
    } finally {
      await stopSidecar(proc);
    }
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
