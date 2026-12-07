// Runner for the Antigravity CLI (`agy`). Desktop only. The page may only say "run this prompt" (an id and text):
// the executable is chosen and stored here in main, the arguments are fixed, nothing from the page reaches argv or
// the environment, and the process is started without a shell. Output streams back as events keyed by the page's id.
//
// Text only, checked against agy 1.5.25 on Windows: by default `agy -p` is a full agent that writes files, reads
// outside its folder and searches the web without asking. Three layers turn that off:
//  1. A custom agent with no tools (`tools: []`, `excludeDefaultComponents: true`), written into each run's own empty
//     folder and selected with `--agent`. With it the model has no file, shell, web or browser tool.
//  2. Session-only settings (`--settings`, never saved) that deny every file, command, URL and MCP permission and ask
//     for review of everything else; a headless run answers "no" to every review.
//  3. This runner: the prompt is sent only after the CLI's `init` event names our agent and the strict permission
//     mode (an older CLI that ignores either never sees the prompt), and any tool step ends the run.
// The prompt goes in as one stream-json message on stdin, never in argv; slash commands are off.
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  realpathSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { randomBytes } from "node:crypto";
import type { AgyEvent, AiErrorKind } from "@postapad/core";

/** The tool-free agent each run uses; its definition is written into the run's empty folder. */
export const AGY_AGENT = "postapad-text";
export const AGY_AGENT_FILE = [
  "---",
  `name: ${AGY_AGENT}`,
  "description: Answers with text only.",
  "tools: []",
  "excludeDefaultComponents: true",
  "---",
  "You answer with plain text only. You have no tools and no access to files, commands or the web.",
  "",
].join("\n");
/** The permission mode the `init` event must report before the prompt is sent. */
export const AGY_PERMISSION_MODE = "strict";
/** Settings for this run only (the CLI never saves `--settings`). */
export const AGY_SETTINGS = JSON.stringify({
  agentMode: "",
  toolPermission: AGY_PERMISSION_MODE,
  allowNonWorkspaceAccess: false,
  disableSlashCommands: true,
  permissions: {
    deny: [
      "command(*)",
      "unsandboxed(*)",
      "read_file(*)",
      "write_file(*)",
      "read_url(*)",
      "execute_url(*)",
      "mcp(*)",
    ],
  },
});
/** Fixed arguments; nothing in them comes from the page. Do not add flags without re-checking a real install. */
export const AGY_ARGS: readonly string[] = [
  "--agent",
  AGY_AGENT,
  "--settings",
  AGY_SETTINGS,
  "--disable-slash-commands",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
];
/** The one stdin line that carries the prompt. */
export const agyInputLine = (prompt: string): string =>
  `${JSON.stringify({ event: "user", message: { role: "user", content: prompt } })}\n`;
export const AGY_TIMEOUT_MS = 5 * 60_000;
export const AGY_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
export const AGY_MAX_PROMPT_BYTES = 2 * 1024 * 1024;
/** Running processes allowed per window and in total; more is refused with a rate-limit error. */
export const AGY_MAX_PER_OWNER = 2;
export const AGY_MAX_TOTAL = 4;
const STDERR_MAX = 2048;
const MESSAGE_MAX = 300;

// ---------------------------------------------------------------------------------------------------------------
// Executable path: chosen in main, stored in main

/** A path main may run: absolute, an existing file, and (Windows) a real executable, never a script a shell must run. */
export function isRunnablePath(
  p: unknown,
  platform: string,
  isFile: (p: string) => boolean,
): p is string {
  if (typeof p !== "string" || p.length === 0 || p.length > 1024 || /[\0\r\n]/.test(p))
    return false;
  if (!isAbsolute(p)) return false;
  if (platform === "win32" && ![".exe", ".com"].includes(extname(p).toLowerCase())) return false;
  return isFile(p);
}

/** The first `agy` on PATH that passes `isRunnablePath`, else null. */
export function findOnPath(
  env: NodeJS.ProcessEnv,
  platform: string,
  isFile: (p: string) => boolean,
): string | null {
  const raw = env.PATH ?? env.Path ?? "";
  const names = platform === "win32" ? ["agy.exe", "agy.com"] : ["agy"];
  for (const dir of raw.split(platform === "win32" ? ";" : delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    for (const n of names) {
      const full = join(dir, n);
      if (isRunnablePath(full, platform, isFile)) return full;
    }
  }
  return null;
}

export const isFileSync = (p: string): boolean => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

export interface AgyStore {
  get(): string | null;
  set(path: string): void;
  /** The one agy version the user allowed although it was not checked, or null. */
  confirmed(): string | null;
  setConfirmed(version: string): void;
}

/** Remembers the chosen executable and the confirmed version in one small JSON file (atomic write). */
export function createAgyStore(file: string, platform: string = process.platform): AgyStore {
  const read = (): { path: unknown; confirmed: unknown } => {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (typeof parsed === "object" && parsed !== null) {
        const o = parsed as Record<string, unknown>;
        return { path: o.path, confirmed: o.confirmed };
      }
    } catch {
      /* missing or broken: nothing stored */
    }
    return { path: null, confirmed: null };
  };
  const write = (value: { path: unknown; confirmed: unknown }): void => {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    const fd = openSync(tmp, "w");
    try {
      writeSync(fd, JSON.stringify(value));
      fsyncSync(fd);
    } catch (err) {
      closeSync(fd);
      try {
        unlinkSync(tmp);
      } catch {
        /* best effort */
      }
      throw err;
    }
    closeSync(fd);
    renameSync(tmp, file);
  };
  return {
    get() {
      const p = read().path;
      return isRunnablePath(p, platform, isFileSync) ? p : null;
    },
    set(path) {
      if (!isRunnablePath(path, platform, isFileSync)) throw new Error("not-runnable");
      write({ ...read(), path });
    },
    confirmed() {
      const v = read().confirmed;
      return typeof v === "string" && VERSION_RE.test(v) ? v : null;
    },
    setConfirmed(version) {
      if (!VERSION_RE.test(version)) throw new Error("bad-version");
      write({ ...read(), confirmed: version });
    },
  };
}

/** The variables the CLI sees: the sidecar's minimal set plus the home/profile it keeps its login in. */
export function agyEnv(env: NodeJS.ProcessEnv, platform: string): NodeJS.ProcessEnv {
  const keys =
    platform === "win32"
      ? [
          "SystemRoot",
          "TEMP",
          "TMP",
          "PATH",
          "USERPROFILE",
          "APPDATA",
          "LOCALAPPDATA",
          "HOMEDRIVE",
          "HOMEPATH",
        ]
      : [
          "PATH",
          "TMPDIR",
          "HOME",
          "USER",
          "LANG",
          "XDG_CONFIG_HOME",
          "XDG_DATA_HOME",
          "XDG_CACHE_HOME",
        ];
  const out: NodeJS.ProcessEnv = {};
  for (const k of keys) {
    const v = env[k] ?? (platform === "win32" ? env[k.toUpperCase()] : undefined);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Runner

export interface AgyRunnerDeps {
  /** The executable to run now, or null when none is set up. */
  executable(): string | null;
  emit(owner: number, event: AgyEvent): void;
  log: { error(event: string, fields?: Record<string, unknown>): void };
  env?: NodeJS.ProcessEnv;
  /** Tests point this at a fake; production leaves the fixed `AGY_ARGS`. */
  args?: readonly string[];
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxPromptBytes?: number;
  /** Removes paths, addresses and secret-shaped text from CLI stderr before it goes to the page. */
  redact(text: string): string;
  /** Parent of the per-run working folders (tests); default is the OS temp folder. */
  tempRoot?: string;
  maxPerOwner?: number;
  maxTotal?: number;
  spawn?: typeof nodeSpawn;
  killTree?: (child: ChildProcess) => void;
}

export interface AgyRunner {
  /** `exe`, when given, is the program to run instead of asking `executable()` again (the caller checked it). */
  run(owner: number, req: { id: number; prompt: string }, exe?: string): void;
  abort(owner: number, id: number): void;
  closeOwner(owner: number): void;
  /** Number of live processes (tests). */
  active(): number;
}

/** Ends the process and everything it started. */
export function killProcessTree(child: ChildProcess, platform: string = process.platform): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    if (platform === "win32") {
      const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      const k = nodeSpawn(taskkill, ["/PID", String(pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
      k.on("error", () => {
        child.kill("SIGKILL");
      });
      k.unref();
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

const clip = (s: string): string =>
  Array.from(s, (c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? " " : c))
    .join("")
    .trim()
    .slice(0, MESSAGE_MAX);

// ---------------------------------------------------------------------------------------------------------------
// Output: one JSON event per line

export type AgyLine =
  | { kind: "init"; agent: string | null; permissionMode: string | null; toolsKnown: boolean }
  | { kind: "text"; text: string }
  /** A step that does nothing: the prompt, an empty answer delta, the CLI's note about a refused call. */
  | { kind: "quiet" }
  /** A step this runner does not allow (any tool call, or a step type it does not know). */
  | { kind: "step"; type: string }
  | { kind: "result"; ok: boolean; error: string }
  | { kind: "blank" }
  /** Not JSON, or an event this runner does not know: after the prompt is sent, this ends the run. */
  | { kind: "unknown" };

/**
 * Every tool name the `init` event of agy 1.5.25 lists. It lists them all even under the tool-free agent (the agent's
 * own tool set is not reported), so this cannot confirm layer 1; it makes a CLI that brings a tool we have not seen
 * fail closed until someone checks it again.
 */
export const AGY_KNOWN_TOOLS: ReadonlySet<string> = new Set([
  "ask_custom_permission",
  "ask_permission",
  "ask_question",
  "browser_click_element",
  "browser_drag_pixel_to_pixel",
  "browser_get_dom",
  "browser_get_network_request",
  "browser_input",
  "browser_list_network_requests",
  "browser_mouse_down",
  "browser_mouse_up",
  "browser_move_mouse",
  "browser_press_key",
  "browser_refresh_page",
  "browser_resize_window",
  "browser_scroll",
  "browser_scroll_dom",
  "browser_select_option",
  "browser_subagent",
  "call_mcp_tool",
  "capture_browser_console_logs",
  "capture_browser_screenshot",
  "click_browser_pixel",
  "command_status",
  "define_subagent",
  "delete_knowledge",
  "execute_browser_javascript",
  "find_by_name",
  "finish",
  "generate_image",
  "grep_search",
  "invoke_subagent",
  "list_browser_pages",
  "list_dir",
  "list_permissions",
  "list_plugin_accounts",
  "list_resources",
  "manage_inbox",
  "manage_subagents",
  "manage_task",
  "multi_replace_file_content",
  "notebook_edit",
  "notebook_execution",
  "open_browser_url",
  "read_browser_page",
  "read_resource",
  "read_url_content",
  "replace_file_content",
  "run_command",
  "run_workflow",
  "schedule",
  "search_marketplace",
  "search_web",
  "sed_file",
  "send_command_input",
  "send_message",
  "view_file",
  "wait",
  "wait_5_seconds",
  "write_to_file",
]);

/** Step types that carry no action: the prompt, the answer, and the CLI's note about a refused call. */
const QUIET_STEPS = new Set(["user_input", "agent_response", "error_message"]);

const rec = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** Reads one stdout line of `--output-format stream-json`. Anything that is not a known event is "unknown". */
export function parseAgyLine(line: string): AgyLine {
  if (line.trim() === "") return { kind: "blank" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { kind: "unknown" };
  }
  const ev = rec(parsed);
  if (!ev) return { kind: "unknown" };
  if (ev.event === "init") {
    const init = rec(ev.init);
    const tools: unknown = init?.tools;
    return {
      kind: "init",
      agent: str(init?.agent),
      permissionMode: str(init?.permission_mode),
      toolsKnown:
        Array.isArray(tools) && tools.every((t) => typeof t === "string" && AGY_KNOWN_TOOLS.has(t)),
    };
  }
  if (ev.event === "step_update") {
    const step = rec(ev.step_update);
    const type = str(step?.step_type) ?? "";
    if (!QUIET_STEPS.has(type)) return { kind: "step", type };
    const text = type === "agent_response" ? str(step?.text_delta) : null;
    return text ? { kind: "text", text } : { kind: "quiet" };
  }
  if (ev.event === "result") {
    const result = rec(ev.result);
    return {
      kind: "result",
      ok: result?.status === "SUCCESS",
      error: str(result?.error) ?? "",
    };
  }
  return { kind: "unknown" };
}

const MAX_RUN_DIR_DEPTH = 4;

/** Removes the per-run folder: links are unlinked (never followed), folders are emptied first, a few levels deep. */
export function removeRunDir(dir: string, depth = 0): void {
  try {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      try {
        if (lstatSync(p).isDirectory()) {
          if (depth < MAX_RUN_DIR_DEPTH) removeRunDir(p, depth + 1);
          else rmdirSync(p);
        } else unlinkSync(p);
      } catch {
        /* best effort */
      }
    }
    rmdirSync(dir);
  } catch {
    /* best effort */
  }
}

/** A fresh empty folder for one run, holding only the tool-free agent definition. */
function makeRunDir(root: string): string {
  // Resolve the root first (macOS temp is a symlink), so the folder's path is the real one the child sees.
  const dir = mkdtempSync(join(realpathSync(root), "postapad-agy-"));
  try {
    const agents = join(dir, ".agents", "agents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, `${AGY_AGENT}.md`), AGY_AGENT_FILE, { flag: "wx" });
  } catch (err) {
    removeRunDir(dir);
    throw err;
  }
  return dir;
}

export function createAgyRunner(deps: AgyRunnerDeps): AgyRunner {
  const spawn = deps.spawn ?? nodeSpawn;
  const kill = deps.killTree ?? ((c: ChildProcess) => killProcessTree(c));
  const timeoutMs = deps.timeoutMs ?? AGY_TIMEOUT_MS;
  const maxOut = deps.maxOutputBytes ?? AGY_MAX_OUTPUT_BYTES;
  const maxPrompt = deps.maxPromptBytes ?? AGY_MAX_PROMPT_BYTES;
  const args = deps.args ?? AGY_ARGS;
  const maxPerOwner = deps.maxPerOwner ?? AGY_MAX_PER_OWNER;
  const maxTotal = deps.maxTotal ?? AGY_MAX_TOTAL;
  const live = new Map<string, { owner: number; stop(): void }>();
  const keyOf = (owner: number, id: number): string => `${owner}:${id}`;

  const run: AgyRunner["run"] = (owner, req, checked) => {
    const { id } = req;
    const fail = (kind: AiErrorKind, message: string): void => {
      deps.emit(owner, { id, t: "error", kind, message });
    };
    if (live.has(keyOf(owner, id))) return fail("config", "Duplicate request id.");
    const exe = checked ?? deps.executable();
    if (exe === null) return fail("config", "The Antigravity CLI is not set up.");
    if (Buffer.byteLength(req.prompt, "utf8") > maxPrompt) {
      return fail("config", "The prompt is too large.");
    }
    let mine = 0;
    for (const v of live.values()) if (v.owner === owner) mine++;
    if (mine >= maxPerOwner || live.size >= maxTotal) {
      return fail(
        "rate-limit",
        "Too many Antigravity CLI runs at once. Try again when one has finished.",
      );
    }
    // Each run starts in its own empty folder, so the CLI never works inside the app's or the user's files.
    let cwd: string;
    try {
      cwd = makeRunDir(deps.tempRoot ?? tmpdir());
    } catch {
      return fail("cli", "The Antigravity CLI could not be started.");
    }
    let child: ChildProcess;
    try {
      child = spawn(exe, [...args], {
        cwd,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        env: deps.env ?? agyEnv(process.env, process.platform),
      });
    } catch {
      removeRunDir(cwd);
      return fail("cli", "The Antigravity CLI could not be started.");
    }

    let settled = false;
    let exited = false;
    let sent = false;
    let answered = false;
    let bytes = 0;
    let pending = "";
    let stderr = "";
    const decoder = new StringDecoder("utf8");
    const key = keyOf(owner, id);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (): void => {
      settled = true;
      if (timer) clearTimeout(timer);
      live.delete(key);
    };
    // Settles once; the first outcome wins and the process is ended if it is still running.
    const end = (event: AgyEvent | null): void => {
      if (settled) return;
      finish();
      if (event) deps.emit(owner, event);
      // Never signal a PID after the process is gone: the OS may have given it to another program.
      if (!exited) kill(child);
    };
    const cliError = (message: string): AgyEvent => ({ id, t: "error", kind: "cli", message });
    const clean = (text: string): string => clip(deps.redact(text.split(cwd).join("<tmp>")));
    live.set(key, { owner, stop: () => end(null) });
    timer = setTimeout(() => {
      end({
        id,
        t: "error",
        kind: "timeout",
        message: "The Antigravity CLI did not answer in time.",
      });
    }, timeoutMs);

    const onLine = (line: string): void => {
      if (settled) return;
      const ev = parseAgyLine(line);
      if (ev.kind === "blank") return;
      if (!sent) {
        // The prompt leaves only once the CLI confirms the tool-free agent, the strict mode and known tools.
        if (
          ev.kind !== "init" ||
          ev.agent !== AGY_AGENT ||
          ev.permissionMode !== AGY_PERMISSION_MODE ||
          !ev.toolsKnown
        ) {
          deps.log.error("agy-unsupported", { event: ev.kind });
          end(
            cliError(
              "This version of the Antigravity CLI cannot be limited to text answers, so it was not used.",
            ),
          );
          return;
        }
        sent = true;
        child.stdin?.end(agyInputLine(req.prompt), "utf8");
        return;
      }
      // Fail closed: after the prompt only quiet steps, answer text and the result are allowed.
      if (ev.kind === "quiet") return;
      if (ev.kind === "text") {
        deps.emit(owner, { id, t: "chunk", text: ev.text });
        return;
      }
      if (ev.kind === "result") {
        if (ev.ok) answered = true;
        else {
          const tail = clean(ev.error);
          end(cliError(`The Antigravity CLI reported an error.${tail ? ` ${tail}` : ""}`));
        }
        return;
      }
      deps.log.error("agy-step-refused", {
        event: ev.kind,
        type: ev.kind === "step" ? ev.type.slice(0, 40) : "",
      });
      end(cliError("The Antigravity CLI tried to use a tool, so the run was stopped."));
    };

    child.on("exit", () => {
      exited = true;
    });
    child.on("error", () => {
      if (child.pid === undefined) {
        exited = true;
        removeRunDir(cwd);
      }
      end(cliError("The Antigravity CLI could not be started."));
    });
    child.stdout?.on("data", (buf: Buffer) => {
      if (settled) return;
      bytes += buf.length;
      if (bytes > maxOut) {
        end({
          id,
          t: "error",
          kind: "bad-response",
          message: "The Antigravity CLI sent too much output.",
        });
        return;
      }
      const lines = (pending + decoder.write(buf)).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) onLine(line);
    });
    child.stderr?.on("data", (buf: Buffer) => {
      if (stderr.length < STDERR_MAX)
        stderr += buf.toString("utf8").slice(0, STDERR_MAX - stderr.length);
    });
    child.on("close", (code) => {
      exited = true;
      removeRunDir(cwd);
      if (settled) return;
      const rest = pending + decoder.end();
      pending = "";
      if (rest) onLine(rest);
      if (settled) return;
      if (code === 0 && answered) {
        finish();
        deps.emit(owner, { id, t: "end" });
        return;
      }
      deps.log.error("agy-exit", { code, sent });
      const tail = clean(stderr);
      end(
        cliError(
          code === 0
            ? "The Antigravity CLI ended without an answer."
            : `The Antigravity CLI exited with code ${String(code)}.${tail ? ` ${tail}` : ""}`,
        ),
      );
    });
    // A CLI that exits without reading stdin closes the pipe: not an error of ours.
    child.stdin?.on("error", () => undefined);
  };

  return {
    run,
    abort(owner, id) {
      live.get(keyOf(owner, id))?.stop();
    },
    closeOwner(owner) {
      for (const v of [...live.values()]) if (v.owner === owner) v.stop();
    },
    active: () => live.size,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Version and leftovers

/** The agy version the text-only layers were last checked on with the real CLI (agy.live.test.ts). */
export const AGY_CHECKED_VERSION = "1.5.25";
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;
const VERSION_TIMEOUT_MS = 10_000;

/**
 * Runs `<exe> --version` (one fixed argument, no shell, no input) in its own empty folder, like a real run, and returns
 * "x.y.z", or null. A program that does not answer in time is ended with its whole process tree.
 */
export function readAgyVersion(
  exe: string,
  opts: {
    spawn?: typeof nodeSpawn;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    tempRoot?: string;
    killTree?: (child: ChildProcess) => void;
  } = {},
): Promise<string | null> {
  return new Promise((resolve) => {
    let out = "";
    let cwd: string;
    try {
      cwd = mkdtempSync(join(realpathSync(opts.tempRoot ?? tmpdir()), "postapad-agy-"));
    } catch {
      resolve(null);
      return;
    }
    let child: ChildProcess;
    try {
      child = (opts.spawn ?? nodeSpawn)(exe, ["--version"], {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
        env: opts.env ?? agyEnv(process.env, process.platform),
      });
    } catch {
      removeRunDir(cwd);
      resolve(null);
      return;
    }
    let exited = false;
    const timer = setTimeout(() => {
      if (!exited) (opts.killTree ?? ((c: ChildProcess) => killProcessTree(c)))(child);
    }, opts.timeoutMs ?? VERSION_TIMEOUT_MS);
    child.stdout?.on("data", (buf: Buffer) => {
      if (out.length < 256) out += buf.toString("utf8").slice(0, 256 - out.length);
    });
    child.on("exit", () => {
      exited = true;
    });
    child.on("error", () => {
      clearTimeout(timer);
      if (child.pid === undefined) removeRunDir(cwd);
      resolve(null);
    });
    child.on("close", (code) => {
      exited = true;
      clearTimeout(timer);
      removeRunDir(cwd);
      const m = /^\s*v?(\d{1,4}\.\d{1,4}\.\d{1,6})\b/.exec(out);
      resolve(code === 0 && m ? (m[1] ?? null) : null);
    });
  });
}

const DAY_MS = 24 * 60 * 60_000;

/** Removes `postapad-agy-*` run folders older than a day that an earlier run could not remove (an app that quit). */
export function sweepRunDirs(root: string, now: number = Date.now(), maxAgeMs = DAY_MS): void {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    if (!/^postapad-agy-[A-Za-z0-9]{6}$/.test(name)) continue;
    const p = join(root, name);
    try {
      const st = lstatSync(p);
      if (st.isDirectory() && now - st.mtimeMs > maxAgeMs) removeRunDir(p);
    } catch {
      /* best effort */
    }
  }
}
