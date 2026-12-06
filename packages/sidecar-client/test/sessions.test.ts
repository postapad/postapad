// Runs the shared scripted sessions (fixtures/sidecar/sessions) against the real binary, like the Rust test
// does (docs/desktop/SIDECAR-PROTOCOL.md section 13.1).
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { locateBinary } from "./harness";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "../../../fixtures/sidecar");
const { path: bin, tried } = locateBinary();

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Step =
  | { send: Json }
  | { sendRaw: string }
  | { expect: Json }
  | { expectAnyOrder: Json[] }
  | { fs: { write: string; text: string } | { remove: string } | { rename: [string, string] } };

function matches(pattern: Json, value: Json | undefined, binds: Map<string, Json>): boolean {
  if (typeof pattern === "string") {
    if (pattern === "$any") return true;
    if (pattern.startsWith("$bind:")) {
      binds.set(pattern.slice(6), value ?? null);
      return true;
    }
    if (pattern.startsWith("$ref:")) {
      return JSON.stringify(binds.get(pattern.slice(5))) === JSON.stringify(value);
    }
    return pattern === value;
  }
  if (Array.isArray(pattern)) {
    return (
      Array.isArray(value) &&
      pattern.length === value.length &&
      pattern.every((p, i) => matches(p, value[i], binds))
    );
  }
  if (pattern !== null && typeof pattern === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const keys = Object.keys(pattern);
    return (
      keys.length === Object.keys(value).length &&
      keys.every((k) => k in value && matches(pattern[k]!, value[k], binds))
    );
  }
  return pattern === value;
}

async function runSession(binary: string, name: string): Promise<void> {
  const session = JSON.parse(
    await readFile(join(fixtures, "sessions", `${name}.json`), "utf8"),
  ) as {
    vault: string | null;
    steps: Step[];
  };
  const parent = await mkdtemp(join(tmpdir(), "postapad-session-"));
  const vault = join(parent, "vault");
  try {
    const args = ["sidecar", "--vault", vault];
    if (session.vault === null) args.push("--create");
    else await cp(join(fixtures, "vaults", session.vault), vault, { recursive: true });
    const child = spawn(binary, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    child.stdin.on("error", () => undefined);
    const frames: Json[] = [];
    let waiting: (() => void) | null = null;
    let ended = false;
    let buffer = Buffer.alloc(0);
    child.stdout.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (let nl = buffer.indexOf(0x0a); nl >= 0; nl = buffer.indexOf(0x0a)) {
        frames.push(JSON.parse(buffer.subarray(0, nl).toString("utf8")) as Json);
        buffer = buffer.subarray(nl + 1);
      }
      waiting?.();
    });
    const exited = new Promise<number | null>((resolve) => {
      child.on("close", (code) => {
        ended = true;
        waiting?.();
        resolve(code);
      });
    });
    // A deadline only fails a hung test; it never orders steps.
    const next = async (): Promise<Json> => {
      const guard = setTimeout(() => child.kill(), 30_000);
      try {
        const empty = (): boolean => frames.length === 0;
        while (empty()) {
          await new Promise<void>((resolve) => {
            waiting = resolve;
            if (ended) resolve();
          });
          if (empty() && ended) {
            throw new Error(`${name}: the sidecar ended before the expected frame`);
          }
        }
        return frames.shift()!;
      } finally {
        clearTimeout(guard);
        waiting = null;
      }
    };
    const binds = new Map<string, Json>();
    for (const [i, step] of session.steps.entries()) {
      const where = `${name} step ${i}`;
      if ("send" in step) child.stdin.write(JSON.stringify(step.send) + "\n");
      else if ("sendRaw" in step) child.stdin.write(step.sendRaw + "\n");
      else if ("expect" in step) {
        const got = await next();
        expect(
          matches(step.expect, got, binds),
          `${where}: expected ${JSON.stringify(step.expect)}, got ${JSON.stringify(got)}`,
        ).toBe(true);
      } else if ("expectAnyOrder" in step) {
        const got: Json[] = [];
        const count = step.expectAnyOrder.length;
        for (let k = 0; k < count; k++) got.push(await next());
        for (const pattern of step.expectAnyOrder) {
          const at = got.findIndex((g) => matches(pattern, g, binds));
          expect(
            at,
            `${where}: no frame matches ${JSON.stringify(pattern)}; got ${JSON.stringify(got)}`,
          ).toBeGreaterThanOrEqual(0);
          got.splice(at, 1);
        }
      } else {
        const op = step.fs;
        if ("write" in op) {
          await mkdir(dirname(join(vault, op.write)), { recursive: true });
          await writeFile(join(vault, op.write), op.text);
        } else if ("remove" in op) await rm(join(vault, op.remove));
        else await rename(join(vault, op.rename[0]), join(vault, op.rename[1]));
      }
    }
    child.stdin.end();
    expect(await exited, `${name}: exit code on end of input`).toBe(0);
    expect(frames, `${name}: unexpected frame after the last step`).toEqual([]);
  } finally {
    await rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

if (bin === null && process.env.CI) {
  describe("sidecar sessions", () => {
    it("needs the sidecar binary", () => {
      expect.fail(`sidecar binary not found at ${tried}; CI must build it before the tests`);
    });
  });
} else if (bin === null) {
  describe.skip(`sidecar sessions (skipped: binary not built at ${tried})`, () => {
    it("is skipped", () => undefined);
  });
} else {
  describe("sidecar sessions", async () => {
    const names = (await readdir(join(fixtures, "sessions")))
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.slice(0, -5))
      .sort();
    for (const name of names) {
      it(
        name,
        async () => {
          await runSession(bin, name);
        },
        60_000,
      );
    }
  });
}
