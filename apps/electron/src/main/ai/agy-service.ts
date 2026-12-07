// Ties the CLI runner to its executable choice: the stored path, else `agy` found on PATH. Only the file name is ever
// reported to the page.
import { homedir } from "node:os";
import { basename } from "node:path";
import type { AgyStatus } from "@postapad/core";
import { redactString } from "../log";
import type { AgyService } from "./ipc";
import {
  createAgyRunner,
  createAgyStore,
  findOnPath,
  isFileSync,
  isRunnablePath,
  type AgyRunnerDeps,
  type AgyStore,
} from "./agy";

/**
 * The CLI provider exists only in a development run that asks for it: an unpackaged app with POSTAPAD_AI_AGY=1.
 * No confirmed way to start the CLI without tools is known, so a packaged app never offers or runs it.
 */
export function agyProviderEnabled(isPackaged: boolean, env: NodeJS.ProcessEnv): boolean {
  return !isPackaged && env.POSTAPAD_AI_AGY === "1";
}

export interface AgyServiceDeps {
  /** Whether the provider may be offered and run at all (`agyProviderEnabled`). */
  enabled: boolean;
  file: string;
  log: AgyRunnerDeps["log"];
  /** Shows a file picker over the window and returns the chosen path, or null when cancelled. */
  pick(windowId: number): Promise<string | null>;
  store?: AgyStore;
  runner?: Partial<AgyRunnerDeps>;
  /** Home folder removed from CLI error text (tests). */
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  isFile?: (p: string) => boolean;
}

export function createAgyService(deps: AgyServiceDeps): AgyService {
  const platform = deps.platform ?? process.platform;
  const isFile = deps.isFile ?? isFileSync;
  const store = deps.store ?? createAgyStore(deps.file, platform);
  const executable = (): string | null =>
    deps.enabled ? (store.get() ?? findOnPath(deps.env ?? process.env, platform, isFile)) : null;
  const status = (): AgyStatus => {
    const exe = executable();
    return {
      enabled: deps.enabled,
      available: exe !== null,
      name: exe === null ? null : basename(exe),
    };
  };
  const redact = (text: string): string => redactString(text, { home: deps.home ?? homedir() });
  return {
    attach: (emit) => createAgyRunner({ redact, ...deps.runner, executable, emit, log: deps.log }),
    status,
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
      return status();
    },
  };
}
