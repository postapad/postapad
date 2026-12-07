// Runner for the Antigravity CLI (`agy -p`). Desktop only. The page may only say "run this prompt" (an id and text):
// the executable is chosen and stored here in main, the arguments are fixed, nothing from the page reaches argv or
// the environment, and the process is started without a shell. Output streams back as events keyed by the page's id.
//
// UNVERIFIED: the CLI contract. Public docs describe `-p` / `--print` as a one-shot headless mode, but whether the
// prompt may come from stdin, and with which exact flag, is not confirmed (the flag takes a value in some versions;
// piped output has had non-TTY bugs). `AGY_ARGS` is the single place to change when a real install says otherwise.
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
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { randomBytes } from "node:crypto";
import type { AgyEvent, AiErrorKind } from "@postapad/core";

/**
 * Fixed arguments. UNVERIFIED: no flag that switches the CLI to a read-only / no-tools / sandboxed mode is confirmed,
 * and the user's own CLI configuration still applies. That is why the provider is off unless an unpackaged build is
 * started with POSTAPAD_AI_AGY=1 (see `agyProviderEnabled`); do not add or change flags without a confirmed no-tools mode.
 */
export const AGY_ARGS: readonly string[] = ["-p", "-"];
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
}

/** Remembers the chosen executable in one small JSON file (atomic write). */
export function createAgyStore(file: string, platform: string = process.platform): AgyStore {
  return {
    get() {
      try {
        const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
        const p =
          typeof parsed === "object" && parsed !== null && "path" in parsed
            ? (parsed as { path: unknown }).path
            : null;
        return isRunnablePath(p, platform, isFileSync) ? p : null;
      } catch {
        return null;
      }
    },
    set(path) {
      if (!isRunnablePath(path, platform, isFileSync)) throw new Error("not-runnable");
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
      const fd = openSync(tmp, "w");
      try {
        writeSync(fd, JSON.stringify({ path }));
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
  run(owner: number, req: { id: number; prompt: string }): void;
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
      const k = nodeSpawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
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

/** Removes the per-run folder: plain files and links are unlinked (never followed), empty folders are removed. */
export function removeRunDir(dir: string): void {
  try {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      try {
        if (lstatSync(p).isDirectory()) rmdirSync(p);
        else unlinkSync(p);
      } catch {
        /* best effort */
      }
    }
    rmdirSync(dir);
  } catch {
    /* best effort */
  }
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

  const run: AgyRunner["run"] = (owner, req) => {
    const { id } = req;
    const fail = (kind: AiErrorKind, message: string): void => {
      deps.emit(owner, { id, t: "error", kind, message });
    };
    if (live.has(keyOf(owner, id))) return fail("config", "Duplicate request id.");
    const exe = deps.executable();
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
      // Resolve the root first (macOS temp is a symlink), so the folder's path is the real one the child sees.
      cwd = mkdtempSync(join(realpathSync(deps.tempRoot ?? tmpdir()), "postapad-agy-"));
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
    let bytes = 0;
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
    live.set(key, { owner, stop: () => end(null) });
    timer = setTimeout(() => {
      end({
        id,
        t: "error",
        kind: "timeout",
        message: "The Antigravity CLI did not answer in time.",
      });
    }, timeoutMs);

    child.on("exit", () => {
      exited = true;
    });
    child.on("error", () => {
      if (child.pid === undefined) {
        exited = true;
        removeRunDir(cwd);
      }
      end({ id, t: "error", kind: "cli", message: "The Antigravity CLI could not be started." });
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
      const text = decoder.write(buf);
      if (text) deps.emit(owner, { id, t: "chunk", text });
    });
    child.stderr?.on("data", (buf: Buffer) => {
      if (stderr.length < STDERR_MAX)
        stderr += buf.toString("utf8").slice(0, STDERR_MAX - stderr.length);
    });
    child.on("close", (code) => {
      exited = true;
      removeRunDir(cwd);
      if (settled) return;
      const rest = decoder.end();
      if (rest) deps.emit(owner, { id, t: "chunk", text: rest });
      if (code === 0) {
        finish();
        deps.emit(owner, { id, t: "end" });
        return;
      }
      deps.log.error("agy-exit", { code });
      const tail = clip(deps.redact(stderr.split(cwd).join("<tmp>")));
      end({
        id,
        t: "error",
        kind: "cli",
        message: `The Antigravity CLI exited with code ${String(code)}.${tail ? ` ${tail}` : ""}`,
      });
    });
    // A CLI that exits without reading stdin closes the pipe: not an error of ours.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(req.prompt, "utf8");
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
