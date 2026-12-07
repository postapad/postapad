// Ties the CLI runner to its executable choice: the stored path, else `agy` found on PATH. Only the file name is ever
// reported to the page.
import { homedir } from "node:os";
import { statSync } from "node:fs";
import { basename } from "node:path";
import type { AgyStatus } from "@postapad/core";
import { redactString } from "../log";
import type { AgyService } from "./ipc";
import {
  createAgyRunner,
  AGY_CHECKED_VERSION,
  createAgyStore,
  findOnPath,
  readAgyVersion,
  isFileSync,
  isRunnablePath,
  type AgyRunnerDeps,
  type AgyStore,
} from "./agy";

/**
 * The CLI provider is offered unless POSTAPAD_AI_AGY=0 switches it off. Offering it starts nothing: the user still has
 * to add it in the AI settings, and it runs only when the program exists (see the text-only layers in `agy.ts`).
 */
export function agyProviderEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.POSTAPAD_AI_AGY !== "0";
}

export interface AgyServiceDeps {
  /** Whether the provider may be offered and run at all (`agyProviderEnabled`). */
  enabled: boolean;
  file: string;
  log: AgyRunnerDeps["log"];
  /** Asks the user in an OS dialog over the window whether runs with this unchecked version are allowed. */
  confirm(windowId: number, version: string): Promise<boolean>;
  /** Shows a file picker over the window and returns the chosen path, or null when cancelled. */
  pick(windowId: number): Promise<string | null>;
  store?: AgyStore;
  runner?: Partial<AgyRunnerDeps>;
  /** Home folder removed from CLI error text (tests). */
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  isFile?: (p: string) => boolean;
  /** Reads the installed version (tests); default runs `<exe> --version`. */
  version?: (exe: string) => Promise<string | null>;
}

export function createAgyService(deps: AgyServiceDeps): AgyService {
  const platform = deps.platform ?? process.platform;
  const isFile = deps.isFile ?? isFileSync;
  const store = deps.store ?? createAgyStore(deps.file, platform);
  const executable = (): string | null =>
    deps.enabled ? (store.get() ?? findOnPath(deps.env ?? process.env, platform, isFile)) : null;
  const readVersion = deps.version ?? ((exe: string) => readAgyVersion(exe));
  // One `--version` run per program file: the answer is kept until the path, size or time of the file changes.
  let cached: { key: string; version: Promise<string | null> } | null = null;
  const versionOf = (exe: string): Promise<string | null> => {
    let key = exe;
    try {
      const st = statSync(exe);
      key = `${exe}|${String(st.size)}|${String(st.mtimeMs)}`;
    } catch {
      /* the run itself reports a missing program */
    }
    if (cached?.key !== key) cached = { key, version: readVersion(exe) };
    return cached.version;
  };
  // The last version read for the current program; status() only reports it and never starts the program.
  let known: { key: string; version: string | null } | null = null;
  const keyOf = (exe: string): string => {
    try {
      const st = statSync(exe);
      return `${exe}|${String(st.size)}|${String(st.mtimeMs)}`;
    } catch {
      return exe;
    }
  };
  const readKnown = async (exe: string): Promise<string | null> => {
    const version = await versionOf(exe);
    known = { key: keyOf(exe), version };
    return version;
  };
  const allowed = (version: string | null): boolean =>
    version !== null && (version === AGY_CHECKED_VERSION || store.confirmed() === version);
  const status = (): AgyStatus => {
    const exe = executable();
    const version = exe !== null && known?.key === keyOf(exe) ? known.version : null;
    return {
      enabled: deps.enabled,
      available: exe !== null,
      name: exe === null ? null : basename(exe),
      version,
      checkedVersion: AGY_CHECKED_VERSION,
      confirmed: allowed(version),
    };
  };
  const check = async (): Promise<AgyStatus> => {
    const exe = executable();
    if (exe !== null) await readKnown(exe);
    return status();
  };
  const redact = (text: string): string => redactString(text, { home: deps.home ?? homedir() });
  return {
    attach: (emit) => {
      const runner = createAgyRunner({ redact, ...deps.runner, executable, emit, log: deps.log });
      // Runs wait for the version check; one that was aborted meanwhile never starts.
      const pending = new Map<string, number>();
      const pkey = (owner: number, id: number): string => `${String(owner)}:${String(id)}`;
      return {
        ...runner,
        run(owner, req) {
          const exe = executable();
          if (exe === null) return runner.run(owner, req);
          const k = pkey(owner, req.id);
          if (pending.has(k)) {
            emit(owner, {
              id: req.id,
              t: "error",
              kind: "config",
              message: "Duplicate request id.",
            });
            return;
          }
          pending.set(k, owner);
          void readKnown(exe).then((version) => {
            if (!pending.delete(k)) return;
            if (allowed(version)) runner.run(owner, req, exe);
            else
              emit(owner, {
                id: req.id,
                t: "error",
                kind: "config",
                message:
                  version === null
                    ? "The version of the Antigravity CLI could not be read, so it was not started."
                    : "This version of the Antigravity CLI has not been checked with Postapad. Allow it in the AI settings first.",
              });
          });
        },
        abort(owner, id) {
          pending.delete(pkey(owner, id));
          runner.abort(owner, id);
        },
        closeOwner(owner) {
          for (const [k, o] of [...pending]) if (o === owner) pending.delete(k);
          runner.closeOwner(owner);
        },
      };
    },
    status: () => Promise.resolve(status()),
    check,
    async confirm(owner) {
      const exe = executable();
      if (exe === null) return status();
      const version = await readKnown(exe);
      if (version === null || allowed(version)) return status();
      if (await deps.confirm(owner, version)) {
        try {
          store.setConfirmed(version);
        } catch (err) {
          deps.log.error("agy-store-failed", {
            code: err instanceof Error ? err.message : "failed",
          });
        }
      }
      return status();
    },
    async choose(owner) {
      if (!deps.enabled) return status();
      const picked = await deps.pick(owner);
      if (picked !== null && isRunnablePath(picked, platform, isFile)) {
        try {
          store.set(picked);
        } catch (err) {
          deps.log.error("agy-store-failed", {
            code: err instanceof Error ? err.message : "failed",
          });
        }
      }
      return check();
    },
  };
}
