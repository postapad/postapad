// The CLI runner against a fake executable (a node script): success, timeout, abort (whole process tree), oversized
// output, non-zero exit, and the path rules. The real `agy` flags are unverified; these tests pin only our side.
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgyEvent } from "@postapad/core";
import {
  agyEnv,
  createAgyRunner,
  createAgyStore,
  findOnPath,
  isRunnablePath,
  killProcessTree,
  AGY_ARGS,
} from "./agy";

let dir = "";
let script = "";
let pidFile = "";

const FAKE = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  const mode = input.split("\\n")[0];
  if (mode === "ok") {
    process.stdout.write("echo:");
    setTimeout(() => process.stdout.write(input.slice(3)), 20);
    setTimeout(() => process.exit(0), 60);
  } else if (mode === "fail") {
    process.stderr.write("boom happened");
    process.exit(3);
  } else if (mode === "big") {
    const chunk = "x".repeat(65536);
    setInterval(() => process.stdout.write(chunk), 1);
  } else if (mode === "cwd") {
    fs.writeFileSync(process.env.FAKE_PIDS + ".cwd", process.cwd());
    fs.writeFileSync("note.txt", "x");
    process.stdout.write("done");
    process.exit(0);
  } else if (mode === "leak") {
    process.stderr.write("failed at " + process.env.FAKE_HOME + "/secret key sk-abcdefghijklmnopqrstuvwxyz0123 https://example.com/x?token=1");
    process.exit(4);
  } else if (mode === "tree") {
    const g = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    fs.writeFileSync(process.env.FAKE_PIDS, process.pid + "," + g.pid);
    setInterval(() => {}, 1000);
  } else {
    setInterval(() => {}, 1000);
  }
});
`;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "agy-test-"));
  script = join(dir, "fake.cjs");
  pidFile = join(dir, "pids.txt");
  writeFileSync(script, FAKE);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function rig(
  opts: {
    timeoutMs?: number;
    maxOutputBytes?: number;
    exe?: string | null;
    maxPerOwner?: number;
    maxTotal?: number;
    tempRoot?: string;
    killTree?: (c: ChildProcess) => void;
  } = {},
) {
  const events: AgyEvent[] = [];
  const waiters: (() => void)[] = [];
  const runner = createAgyRunner({
    executable: () => (opts.exe === undefined ? process.execPath : opts.exe),
    args: [script],
    env: { ...process.env, FAKE_PIDS: pidFile, FAKE_HOME: "HOMEDIR" } as NodeJS.ProcessEnv,
    emit: (_o, e) => {
      events.push(e);
      for (const w of waiters.splice(0)) w();
    },
    log: { error: () => undefined },
    redact: (t) =>
      t
        .split("HOMEDIR")
        .join("~")
        .replace(/sk-[A-Za-z0-9]{20,}/g, "<secret>")
        .replace(/https?:\/\/\S*/g, "https:"),
    tempRoot: opts.tempRoot,
    maxPerOwner: opts.maxPerOwner,
    maxTotal: opts.maxTotal,
    killTree: opts.killTree,
    timeoutMs: opts.timeoutMs,
    maxOutputBytes: opts.maxOutputBytes,
  });
  const until = async (pred: () => boolean, ms = 10_000): Promise<void> => {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > ms) throw new Error("timed out waiting");
      await new Promise<void>((r) => {
        waiters.push(r);
        setTimeout(r, 25);
      });
    }
  };
  const last = () => events.at(-1);
  return { runner, events, until, last };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("agy runner", () => {
  it("sends the prompt on stdin and streams stdout until a clean exit", async () => {
    const r = rig();
    r.runner.run(1, { id: 7, prompt: "ok\nhello" });
    await r.until(() => r.last()?.t === "end");
    const text = r.events.flatMap((e) => (e.t === "chunk" ? [e.text] : [])).join("");
    expect(text).toBe("echo:hello");
    expect(r.events.every((e) => e.id === 7)).toBe(true);
    expect(r.runner.active()).toBe(0);
  });

  it("maps a non-zero exit to a cli error with the exit code", async () => {
    const r = rig();
    r.runner.run(1, { id: 1, prompt: "fail\n" });
    await r.until(() => r.last()?.t === "error");
    expect(r.last()).toMatchObject({ t: "error", kind: "cli" });
    const msg = r.last() as { message: string };
    expect(msg.message).toContain("code 3");
    expect(msg.message).toContain("boom happened");
  });

  it("times out and ends the process", async () => {
    const r = rig({ timeoutMs: 300 });
    r.runner.run(1, { id: 1, prompt: "hang\n" });
    await r.until(() => r.last()?.t === "error");
    expect(r.last()).toMatchObject({ t: "error", kind: "timeout" });
    expect(r.runner.active()).toBe(0);
  });

  it("refuses output beyond the cap", async () => {
    const r = rig({ maxOutputBytes: 200_000 });
    r.runner.run(1, { id: 1, prompt: "big\n" });
    await r.until(() => r.last()?.t === "error");
    expect(r.last()).toMatchObject({ t: "error", kind: "bad-response" });
    const bytes = r.events.reduce((n, e) => n + (e.t === "chunk" ? e.text.length : 0), 0);
    expect(bytes).toBeLessThanOrEqual(200_000);
  });

  it("abort kills the process and its children, and sends nothing more", async () => {
    const r = rig();
    r.runner.run(1, { id: 1, prompt: "tree\n" });
    await r.until(() => {
      try {
        return readFileSync(pidFile, "utf8").includes(",");
      } catch {
        return false;
      }
    });
    const [p, g] = readFileSync(pidFile, "utf8").split(",").map(Number) as [number, number];
    expect(alive(p) && alive(g)).toBe(true);
    r.runner.abort(1, 1);
    const start = Date.now();
    while ((alive(p) || alive(g)) && Date.now() - start < 10_000) {
      await new Promise((res) => setTimeout(res, 50));
    }
    expect(alive(p)).toBe(false);
    expect(alive(g)).toBe(false);
    expect(r.events).toEqual([]);
    expect(r.runner.active()).toBe(0);
  });

  it("closeOwner stops only that window's runs", async () => {
    const r = rig();
    r.runner.run(1, { id: 1, prompt: "hang\n" });
    r.runner.run(2, { id: 1, prompt: "hang\n" });
    expect(r.runner.active()).toBe(2);
    r.runner.closeOwner(1);
    expect(r.runner.active()).toBe(1);
    r.runner.closeOwner(2);
    expect(r.runner.active()).toBe(0);
  });

  it("reports config errors without starting anything", () => {
    const none = rig({ exe: null });
    none.runner.run(1, { id: 1, prompt: "ok\n" });
    expect(none.events).toEqual([expect.objectContaining({ t: "error", kind: "config" })]);
    const missing = rig({ exe: join(dir, "nope.exe") });
    missing.runner.run(1, { id: 2, prompt: "ok\n" });
    return missing
      .until(() => missing.last()?.t === "error")
      .then(() => {
        expect(missing.last()).toMatchObject({ kind: "cli" });
      });
  });

  it("runs each process in a fresh empty folder under the temp root and removes it afterwards", async () => {
    const root = mkdtempSync(join(dir, "root-"));
    const r = rig({ tempRoot: root });
    r.runner.run(1, { id: 1, prompt: "cwd\n" });
    await r.until(() => r.last()?.t === "end");
    const cwd = readFileSync(pidFile + ".cwd", "utf8");
    expect(cwd.startsWith(realpathSync(root))).toBe(true);
    expect(cwd).toContain("postapad-agy-");
    await r.until(() => !existsSync(cwd));
    expect(readdirSync(root)).toEqual([]);
    r.runner.run(1, { id: 2, prompt: "cwd\n" });
    await r.until(() => r.events.filter((e) => e.t === "end").length === 2);
    expect(readFileSync(pidFile + ".cwd", "utf8")).not.toBe(cwd);
  });

  it("removes the folder after an abort too", async () => {
    const root = mkdtempSync(join(dir, "root-"));
    const r = rig({ tempRoot: root });
    r.runner.run(1, { id: 1, prompt: "hang\n" });
    expect(readdirSync(root)).toHaveLength(1);
    r.runner.abort(1, 1);
    await r.until(() => readdirSync(root).length === 0);
  });

  it("allows 2 runs per window and 4 in total, then answers with a rate-limit error", async () => {
    const r = rig();
    r.runner.run(1, { id: 1, prompt: "hang\n" });
    r.runner.run(1, { id: 2, prompt: "hang\n" });
    r.runner.run(1, { id: 3, prompt: "hang\n" });
    expect(r.events).toEqual([expect.objectContaining({ id: 3, kind: "rate-limit" })]);
    r.runner.run(2, { id: 1, prompt: "hang\n" });
    r.runner.run(2, { id: 2, prompt: "hang\n" });
    expect(r.runner.active()).toBe(4);
    r.runner.run(3, { id: 1, prompt: "hang\n" });
    expect(r.events.at(-1)).toMatchObject({ id: 1, kind: "rate-limit" });
    expect(r.runner.active()).toBe(4);
    r.runner.closeOwner(1);
    r.runner.run(3, { id: 2, prompt: "hang\n" });
    expect(r.runner.active()).toBe(3);
    r.runner.closeOwner(2);
    r.runner.closeOwner(3);
  });

  it("does not signal the process after it has exited", async () => {
    const killed: (number | undefined)[] = [];
    const r = rig({ killTree: (c) => killed.push(c.pid) });
    r.runner.run(1, { id: 1, prompt: "fail\n" });
    await r.until(() => r.last()?.t === "error");
    r.runner.run(1, { id: 2, prompt: "ok\nhi" });
    await r.until(() => r.last()?.t === "end");
    expect(killed).toEqual([]);
  });

  it("still signals a running process on timeout", async () => {
    const killed: (number | undefined)[] = [];
    const r = rig({ timeoutMs: 200, killTree: (c) => killed.push(c.pid) });
    r.runner.run(1, { id: 1, prompt: "hang\n" });
    await r.until(() => r.last()?.t === "error");
    expect(killed).toHaveLength(1);
    process.kill(killed[0] as number, "SIGKILL");
  });

  it("redacts the stderr tail before it goes to the page", async () => {
    const r = rig();
    r.runner.run(1, { id: 1, prompt: "leak\n" });
    await r.until(() => r.last()?.t === "error");
    const msg = (r.last() as { message: string }).message;
    expect(msg).toContain("code 4");
    expect(msg).toContain("~/secret");
    expect(msg).not.toContain("HOMEDIR");
    expect(msg).not.toContain("sk-abcdefghijklmnopqrstuvwxyz0123");
    expect(msg).not.toContain("example.com");
  });

  it("uses fixed arguments and a minimal environment", () => {
    expect(AGY_ARGS).toEqual(["-p", "-"]);
    const env = agyEnv(
      { PATH: "p", HOME: "h", OPENAI_API_KEY: "secret", ANTHROPIC_API_KEY: "s" },
      "linux",
    );
    expect(env).toEqual({ PATH: "p", HOME: "h" });
  });

  it("spawns without a shell", () => {
    const calls: { shell: unknown; args: unknown }[] = [];
    const runner = createAgyRunner({
      executable: () => process.execPath,
      args: [script],
      emit: () => undefined,
      log: { error: () => undefined },
      redact: (t) => t,
      spawn: ((cmd: string, args: string[], o: Record<string, unknown>) => {
        calls.push({ shell: o.shell, args });
        return spawn(cmd, args, { ...o, shell: false });
      }) as unknown as typeof spawn,
    });

    runner.run(1, { id: 1, prompt: "hang\n" });
    expect(calls[0]?.shell).toBe(false);
    expect(calls[0]?.args).toEqual([script]);
    runner.closeOwner(1);
  });

  it("killProcessTree tolerates a process without a pid", () => {
    expect(() => killProcessTree({ pid: undefined } as never)).not.toThrow();
  });
});

describe("agy executable rules", () => {
  const win = process.platform === "win32";
  const bin = resolve(dir || tmpdir(), "bin");
  const exe = join(bin, win ? "agy.exe" : "agy");
  const shim = join(bin, "agy.cmd");
  const files = new Set([exe, shim]);
  const isFile = (p: string): boolean => files.has(p);

  it("accepts only absolute existing files; on Windows only .exe/.com", () => {
    expect(isRunnablePath(exe, process.platform, isFile)).toBe(true);
    expect(isRunnablePath("agy", process.platform, isFile)).toBe(false);
    expect(isRunnablePath(join(bin, "other"), process.platform, isFile)).toBe(false);
    expect(isRunnablePath(shim, "win32", isFile)).toBe(false);
    expect(isRunnablePath(5, process.platform, isFile)).toBe(false);
    expect(isRunnablePath(exe + "\n", process.platform, () => true)).toBe(false);
  });

  it("finds agy on PATH, ignoring relative entries", () => {
    expect(findOnPath({ PATH: ["rel", bin].join(delimiter) }, process.platform, isFile)).toBe(exe);
    expect(findOnPath({ PATH: join(bin, "nowhere") }, process.platform, isFile)).toBeNull();
  });

  it("stores the choice atomically and ignores a stale or tampered file", () => {
    const sub = join(dir, "store");
    mkdirSync(sub, { recursive: true });
    const file = join(sub, "ai-agy.json");
    const store = createAgyStore(file);
    expect(store.get()).toBeNull();
    store.set(process.execPath);
    expect(store.get()).toBe(process.execPath);
    expect(() => {
      store.set("relative/agy");
    }).toThrow();
    writeFileSync(file, JSON.stringify({ path: "relative/agy" }));
    expect(store.get()).toBeNull();
    writeFileSync(file, "not json");
    expect(store.get()).toBeNull();
  });
});
