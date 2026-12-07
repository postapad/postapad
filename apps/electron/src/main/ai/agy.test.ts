// The CLI runner against a fake executable (a node script that speaks the stream-json protocol): the init check before
// the prompt leaves, success, tool steps, timeout, abort (whole process tree), oversized output, non-zero exit, and the
// path rules. The real CLI was checked by hand (see the header of agy.ts); these tests pin our side.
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
  parseAgyLine,
  readAgyVersion,
  sweepRunDirs,
  agyInputLine,
  AGY_AGENT,
  AGY_AGENT_FILE,
  AGY_ARGS,
} from "./agy";

let dir = "";
let script = "";
let pidFile = "";

const FAKE = `
// Speaks the CLI's stream-json protocol: an init event first, then one prompt line on stdin, then events.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const step = (type, extra) => out({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: type, ...extra } });
const init = process.argv[2] || "ok";
if (init === "ok") out({ event: "init", init: { cwd: process.cwd(), agent: "postapad-text", tools: [], permission_mode: "strict" } });
else if (init === "wrong-agent") out({ event: "init", init: { cwd: process.cwd(), tools: [], permission_mode: "strict" } });
else if (init === "lenient") out({ event: "init", init: { cwd: process.cwd(), agent: "postapad-text", tools: [], permission_mode: "request-review" } });
else if (init === "early") step("agent_response", { text_delta: "hi" });
else if (init === "newtool") out({ event: "init", init: { cwd: process.cwd(), agent: "postapad-text", tools: ["view_file", "brand_new_tool"], permission_mode: "strict" } });
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  fs.writeFileSync(process.env.FAKE_PIDS + ".stdin", input);
  if (!input) return setInterval(() => {}, 1000);
  const msg = JSON.parse(input);
  const prompt = msg.message.content;
  const mode = prompt.split("\\n")[0];
  const ok = () => out({ event: "result", result: { status: "SUCCESS", response: "" } });
  if (mode === "ok") {
    step("user_input", {});
    step("agent_response", { text_delta: "echo:" });
    setTimeout(() => { step("agent_response", { text_delta: prompt.slice(3) }); ok(); }, 20);
    setTimeout(() => process.exit(0), 60);
  } else if (mode === "fail") {
    process.stderr.write("boom happened");
    process.exit(3);
  } else if (mode === "big") {
    const text = "x".repeat(65536);
    setInterval(() => step("agent_response", { text_delta: text }), 1);
  } else if (mode === "cwd") {
    fs.writeFileSync(process.env.FAKE_PIDS + ".cwd", process.cwd());
    fs.writeFileSync(process.env.FAKE_PIDS + ".agent", fs.readFileSync(".agents/agents/postapad-text.md", "utf8"));
    fs.writeFileSync("note.txt", "x");
    step("agent_response", { text_delta: "done" });
    ok();
    process.exit(0);
  } else if (mode === "leak") {
    process.stderr.write("failed at " + process.env.FAKE_HOME + "/secret key sk-abcdefghijklmnopqrstuvwxyz0123 https://example.com/x?token=1");
    process.exit(4);
  } else if (mode === "tool") {
    step("agent_response", { text_delta: "sure" });
    step("tool", { tool_name: "write_file" });
    setInterval(() => {}, 1000);
  } else if (mode === "resulterr") {
    out({ event: "result", result: { status: "ERROR", error: "quota used up at " + process.env.FAKE_HOME + "/x" } });
    setInterval(() => {}, 1000);
  } else if (mode === "unknownevent") {
    out({ event: "tool_call", tool_call: { name: "x" } });
    setInterval(() => {}, 1000);
  } else if (mode === "reinit") {
    out({ event: "init", init: { agent: "postapad-text", tools: [], permission_mode: "strict" } });
    setInterval(() => {}, 1000);
  } else if (mode === "noanswer") {
    process.exit(0);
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
afterAll(async () => {
  // Windows keeps a folder busy until a fake that was just ended (taskkill runs in the background) is gone.
  for (let i = 0; ; i++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (i >= 100) throw err;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}, 30_000);

function rig(
  opts: {
    timeoutMs?: number;
    maxOutputBytes?: number;
    exe?: string | null;
    maxPerOwner?: number;
    maxTotal?: number;
    tempRoot?: string;
    killTree?: (c: ChildProcess) => void;
    init?: "ok" | "wrong-agent" | "lenient" | "early" | "newtool";
  } = {},
) {
  const events: AgyEvent[] = [];
  const waiters: (() => void)[] = [];
  const runner = createAgyRunner({
    executable: () => (opts.exe === undefined ? process.execPath : opts.exe),
    args: [script, opts.init ?? "ok"],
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
    // Never the real temp folder: runs a test ends early may leave their folder behind.
    tempRoot: opts.tempRoot ?? dir,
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
    expect(readFileSync(pidFile + ".stdin", "utf8")).toBe(agyInputLine("ok\nhello"));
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
    expect(readFileSync(pidFile + ".agent", "utf8")).toBe(AGY_AGENT_FILE);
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
    expect(AGY_ARGS).not.toContain("-p");
    expect(AGY_ARGS).not.toContain("--dangerously-skip-permissions");
    expect(AGY_ARGS.slice(0, 2)).toEqual(["--agent", AGY_AGENT]);
    expect(AGY_ARGS).toContain("--disable-slash-commands");
    const settings = JSON.parse(AGY_ARGS[AGY_ARGS.indexOf("--settings") + 1] ?? "") as {
      toolPermission: string;
      permissions: { deny: string[] };
    };
    expect(settings.toolPermission).toBe("strict");
    for (const rule of ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "mcp(*)"])
      expect(settings.permissions.deny).toContain(rule);
    expect(AGY_AGENT_FILE).toContain("tools: []");
    expect(AGY_AGENT_FILE).toContain("excludeDefaultComponents: true");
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
      tempRoot: dir,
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

  for (const init of ["wrong-agent", "lenient", "early", "newtool"] as const) {
    it(`never sends the prompt when the CLI does not confirm the text-only mode (${init})`, async () => {
      rmSync(pidFile + ".stdin", { force: true });
      const r = rig({ init });
      r.runner.run(1, { id: 1, prompt: "ok\nsecret note" });
      await r.until(() => r.last()?.t === "error");
      expect(r.last()).toMatchObject({ t: "error", kind: "cli" });
      expect((r.last() as { message: string }).message).toContain("cannot be limited");
      expect(r.events.some((e) => e.t === "chunk")).toBe(false);
      expect(r.runner.active()).toBe(0);
      expect(existsSync(pidFile + ".stdin")).toBe(false);
    });
  }

  it("stops the run on any tool step", async () => {
    const killed: (number | undefined)[] = [];
    const r = rig({ killTree: (c) => killed.push(c.pid) });
    r.runner.run(1, { id: 1, prompt: "tool\n" });
    await r.until(() => r.last()?.t === "error");
    expect(r.last()).toMatchObject({ t: "error", kind: "cli" });
    expect((r.last() as { message: string }).message).toContain("tried to use a tool");
    expect(killed).toHaveLength(1);
    process.kill(killed[0] as number, "SIGKILL");
  });

  for (const mode of ["unknownevent", "reinit"]) {
    it(`stops the run on an event it does not allow after the prompt (${mode})`, async () => {
      const r = rig();
      r.runner.run(1, { id: 1, prompt: `${mode}\n` });
      await r.until(() => r.last()?.t === "error");
      expect((r.last() as { message: string }).message).toContain("tried to use a tool");
      expect(r.runner.active()).toBe(0);
    });
  }

  it("reports an error result with its text redacted", async () => {
    const r = rig();
    r.runner.run(1, { id: 1, prompt: "resulterr\n" });
    await r.until(() => r.last()?.t === "error");
    const msg = (r.last() as { message: string }).message;
    expect(msg).toContain("quota used up at ~/x");
    expect(msg).not.toContain("HOMEDIR");
    expect(r.runner.active()).toBe(0);
  });

  it("treats a clean exit without an answer as an error", async () => {
    const r = rig();
    r.runner.run(1, { id: 1, prompt: "noanswer\n" });
    await r.until(() => r.last()?.t === "error");
    expect((r.last() as { message: string }).message).toContain("without an answer");
  });

  it("killProcessTree tolerates a process without a pid", () => {
    expect(() => killProcessTree({ pid: undefined } as never)).not.toThrow();
  });
});

describe("agy output lines", () => {
  const step = (type: string, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({
      event: "step_update",
      step_update: { step_index: 1, step_type: type, ...extra },
    });

  it("reads init, answer text, tool steps and the result", () => {
    expect(
      parseAgyLine(
        JSON.stringify({
          event: "init",
          init: {
            cwd: "x",
            agent: "postapad-text",
            tools: ["run_command"],
            permission_mode: "strict",
          },
        }),
      ),
    ).toEqual({ kind: "init", agent: "postapad-text", permissionMode: "strict", toolsKnown: true });
    expect(parseAgyLine(JSON.stringify({ event: "init", init: {} }))).toEqual({
      kind: "init",
      agent: null,
      permissionMode: null,
      toolsKnown: false,
    });
    for (const tools of [["run_command", "new_tool"], [5], "view_file"])
      expect(parseAgyLine(JSON.stringify({ event: "init", init: { tools } }))).toMatchObject({
        toolsKnown: false,
      });
    expect(parseAgyLine(step("agent_response", { text_delta: "안녕" }))).toEqual({
      kind: "text",
      text: "안녕",
    });
    expect(parseAgyLine(step("agent_response"))).toEqual({ kind: "quiet" });
    expect(parseAgyLine(step("user_input"))).toEqual({ kind: "quiet" });
    expect(parseAgyLine(step("error_message"))).toEqual({ kind: "quiet" });
    expect(parseAgyLine(step("tool", { tool_name: "write_file" }))).toEqual({
      kind: "step",
      type: "tool",
    });
    expect(parseAgyLine(step("something_new"))).toEqual({ kind: "step", type: "something_new" });
    expect(parseAgyLine(step(5 as unknown as string))).toEqual({ kind: "step", type: "" });
    expect(
      parseAgyLine(
        JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "x" } }),
      ),
    ).toEqual({ kind: "result", ok: true, error: "" });
    expect(
      parseAgyLine(JSON.stringify({ event: "result", result: { status: "ERROR", error: "e" } })),
    ).toEqual({ kind: "result", ok: false, error: "e" });
  });

  it("marks blank lines blank and everything else unknown", () => {
    expect(parseAgyLine("")).toEqual({ kind: "blank" });
    expect(parseAgyLine(" \r")).toEqual({ kind: "blank" });
    for (const line of ["warning: something", "[1]", "null", JSON.stringify({ event: "x" })])
      expect(parseAgyLine(line)).toEqual({ kind: "unknown" });
  });

  it("puts the prompt in one JSON line", () => {
    const line = agyInputLine('a\n"b" --agent x');
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1)).not.toContain("\n");
    expect(JSON.parse(line)).toEqual({
      event: "user",
      message: { role: "user", content: 'a\n"b" --agent x' },
    });
  });
});

describe("agy version and leftovers", () => {
  it("reads x.y.z from --version", async () => {
    // node --version prints v<x.y.z>, the same shape.
    expect(await readAgyVersion(process.execPath)).toMatch(/^\d+\.\d+\.\d+$/);
    expect(await readAgyVersion(join(dir, "missing.exe"))).toBeNull();
  });

  it("reads the version in its own empty folder and ends a program that hangs, tree and all", async () => {
    const root = mkdtempSync(join(dir, "ver-"));
    const seen: { cwd: unknown; args: unknown }[] = [];
    const killed: (number | undefined)[] = [];
    const v = await readAgyVersion("agy", {
      tempRoot: root,
      timeoutMs: 200,
      spawn: ((_cmd: string, args: string[], o: Record<string, unknown>) => {
        seen.push({ cwd: o.cwd, args });
        return spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { ...o, shell: false });
      }) as unknown as typeof spawn,
      killTree: (c) => {
        killed.push(c.pid);
        c.kill("SIGKILL");
      },
    });
    expect(v).toBeNull();
    expect(killed).toHaveLength(1);
    expect(seen[0]?.args).toEqual(["--version"]);
    expect(String(seen[0]?.cwd)).toContain("postapad-agy-");
    expect(readdirSync(root)).toEqual([]);
  });

  it("removes only old postapad-agy-* folders, never following links", () => {
    const root = mkdtempSync(join(dir, "sweep-"));
    const old = join(root, "postapad-agy-AAAAAA");
    mkdirSync(join(old, ".agents", "agents"), { recursive: true });
    writeFileSync(join(old, ".agents", "agents", "postapad-text.md"), "x");
    const other = join(root, "keep-me");
    mkdirSync(other);
    const now = Date.now() + 2 * 24 * 60 * 60_000;
    sweepRunDirs(root, Date.now());
    expect(existsSync(old)).toBe(true);
    sweepRunDirs(root, now);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(other)).toBe(true);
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
    expect(store.confirmed()).toBeNull();
    store.setConfirmed("1.6.0");
    expect(store.confirmed()).toBe("1.6.0");
    expect(store.get()).toBe(process.execPath);
    expect(() => {
      store.setConfirmed("1.6.0; rm");
    }).toThrow();
    expect(() => {
      store.set("relative/agy");
    }).toThrow();
    writeFileSync(file, JSON.stringify({ path: "relative/agy" }));
    expect(store.get()).toBeNull();
    writeFileSync(file, "not json");
    expect(store.get()).toBeNull();
  });
});
