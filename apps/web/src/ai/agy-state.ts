// Whether the desktop shell offers the Antigravity CLI at all (its `status().enabled`). Unknown counts as off, so a
// stored agy provider never opens the AI gate before main has said so.
import { getPlatform } from "../platform";

let enabled = false;
const listeners = new Set<() => void>();

export const isAgyEnabled = (): boolean => enabled;

export function setAgyEnabled(on: boolean): void {
  if (enabled === on) return;
  enabled = on;
  for (const l of [...listeners]) l();
}

export function subscribeAgyEnabled(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Asks the shell once; a shell without the AI bridge, or a failed call, leaves it off. */
export function loadAgyEnabled(): Promise<void> {
  const agy = getPlatform().desktop?.ai?.agy;
  if (!agy) return Promise.resolve();
  return agy.status().then(
    (s) => setAgyEnabled(s.enabled),
    () => undefined,
  );
}

/** What the settings card shows. `gated` is false for older shells that have no version check at all. */
export interface AgyView {
  enabled: boolean;
  available: boolean;
  name: string | null;
  version: string | null;
  checkedVersion: string;
  confirmed: boolean;
  gated: boolean;
}

/** The members of the agy bridge this page may call; `check` and `confirm` are missing on older shells. */
export interface AgyBridgeLike {
  status(): Promise<unknown>;
  choose(): Promise<unknown>;
  check?: () => Promise<unknown>;
  confirm?: () => Promise<unknown>;
}

/** Reads a status from the shell's answer; missing or odd fields from an older shell mean "no version gate". */
export function normalizeAgyStatus(raw: unknown): AgyView {
  const r = (raw ?? {}) as Record<string, unknown>;
  const gated = typeof r.confirmed === "boolean" && typeof r.checkedVersion === "string";
  return {
    enabled: r.enabled === true,
    available: r.available === true,
    name: typeof r.name === "string" ? r.name : null,
    version: typeof r.version === "string" ? r.version : null,
    checkedVersion: typeof r.checkedVersion === "string" ? r.checkedVersion : "",
    confirmed: gated ? r.confirmed === true : true,
    gated,
  };
}

/** `check` where the shell has it (it reads the version), else plain `status`; never throws on an older shell. */
export function readAgyStatus(agy: AgyBridgeLike, mode: "status" | "check"): Promise<AgyView> {
  const call = mode === "check" && typeof agy.check === "function" ? agy.check() : agy.status();
  return call.then(normalizeAgyStatus);
}

/** Whether the shell can ask the user to allow an unchecked version. */
export const canConfirmAgy = (agy: AgyBridgeLike | undefined): boolean =>
  typeof agy?.confirm === "function";
