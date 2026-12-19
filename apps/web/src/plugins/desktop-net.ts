// Desktop only: tells the shell, once as the page starts, which origins the plugin net frame may reach (the origins
// plugins declare or the user granted before this start). The shell's request filter then lets that frame's requests
// reach exactly those origins, plus later grants and minus later revokes, until the page loads again. The page's own
// requests never reach them (its connect lock does not list plugin origins). Brokered plugin requests wait for this
// declaration, so their order against it is explicit rather than a matter of timing.
import type { DesktopNetAnswer, DesktopNetRequest, DesktopPlugins } from "@postapad/core";
import { log } from "../debug/log";
import { NetGateError } from "../net/plugin-net-frame";
import { pluginNetOrigins } from "./net-origins";

let declaration: Promise<void> | null = null;
let shell: DesktopPlugins | null = null;
/** The origins main's filter admits for the plugin net frame now: the declaration, plus what the user granted since. */
let admitted = new Set<string>();
/** Origins already put to the user as an `enable` question this page load (a yes or a no is final until reload). */
const asked = new Set<string>();
/** Origins whose `enable` question the user answered with a no this page load (the plugin stays on but cannot connect). */
const denied = new Set<string>();
/** Origins with a question open now (from the hint's button): one in flight per origin. */
const inFlight = new Set<string>();
const listeners = new Set<() => void>();
const changed = (): void => listeners.forEach((fn) => fn());

/** Calls `fn` whenever the denied or in-flight state changes. Returns an unsubscribe function. */
export function subscribeDesktopNetDenied(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Of `origins`, those the user declined and that are not being asked again now. */
export function deniedDesktopNet(origins: readonly string[]): string[] {
  return origins.filter((o) => denied.has(o));
}

/** True while a question for one of `origins` is open (the hint's button waits for it). */
export const desktopNetAsking = (origins: readonly string[]): boolean =>
  origins.some((o) => inFlight.has(o));

/** Notes how a question ended: a no marks the origin, a yes clears it, `busy` / `error` change nothing. */
function settle(origin: string, outcome: DesktopNetOutcome): void {
  log.info("plugin", "net question answered", { outcome });
  if (outcome === "denied") denied.add(origin);
  else if (outcome === "granted") denied.delete(origin);
  else asked.delete(origin);
  changed();
}

/**
 * Call once at startup, right after the connect lock (main.tsx). Later calls return the first declaration. A refusal
 * (another window, a page that did not boot cleanly) leaves the shell admitting nothing; requests then fail as network
 * errors, which the broker reports to the plugin.
 */
export function declareDesktopPluginNet(plugins: DesktopPlugins): Promise<void> {
  shell = plugins;
  const declared = pluginNetOrigins();
  declaration ??= plugins.declareNet(declared).then(
    () => {
      admitted = new Set(declared);
    },
    () => undefined,
  );
  return declaration;
}

/** The shell filters the net frame and takes grants while the page runs (SHELL_API 11); older shells declare once. */
export const desktopNetLive = (): boolean => shell?.requestNet !== undefined;

/** What the page learns from a question to main: the shell's answer, or `error` when the call itself failed. */
export type DesktopNetOutcome = DesktopNetAnswer | "error";

/** Questions to main run one at a time, in order: each origin gets its own dialog, and main is never `busy` with us. */
let questions: Promise<unknown> = Promise.resolve();

/**
 * Asks main (an OS dialog) to admit an origin for the net frame, after the questions already put. Resolves `granted`
 * only after the user said yes, `denied` after a no. Without live support it resolves `error` (the caller then uses the
 * page's own dialog and the origin works after the next start).
 */
export function requestDesktopNet(req: DesktopNetRequest): Promise<DesktopNetOutcome> {
  const ask = async (): Promise<DesktopNetOutcome> => {
    if (!shell?.requestNet) return "error";
    await declaration;
    try {
      const answer = await shell.requestNet(req);
      if (answer === "granted") admitted.add(req.origin);
      return answer;
    } catch {
      return "error";
    }
  };
  const result = questions.then(ask, ask);
  questions = result;
  return result;
}

/**
 * An origin of a plugin enabled mid-session that main does not admit yet: put to the user once, one question after the
 * other. A no is remembered until the page reloads (like a declined slot); only a question that got no answer (`busy`,
 * a failed call) is asked again, at the next change.
 */
export function askDesktopNetFor(grants: readonly { origin: string; plugin: string }[]): void {
  if (!desktopNetLive()) return;
  for (const g of grants) {
    if (admitted.has(g.origin) || asked.has(g.origin)) continue;
    asked.add(g.origin);
    void requestDesktopNet({
      origin: g.origin,
      plugin: g.plugin,
      label: "",
      replaces: null,
      kind: "enable",
    }).then((outcome) => settle(g.origin, outcome));
  }
}

/**
 * The hint's button: asks again for the declined origins among `grants`, one question at a time per origin (no new
 * question while one is open). A yes admits the origin and clears the hint; a no keeps it.
 */
export function askDesktopNetAgain(grants: readonly { origin: string; plugin: string }[]): void {
  if (!desktopNetLive()) return;
  for (const g of grants) {
    if (!denied.has(g.origin) || inFlight.has(g.origin)) continue;
    inFlight.add(g.origin);
    changed();
    void requestDesktopNet({
      origin: g.origin,
      plugin: g.plugin,
      label: "",
      replaces: null,
      kind: "enable",
    }).then((outcome) => {
      inFlight.delete(g.origin);
      settle(g.origin, outcome);
    });
  }
}

/** The plugin lost the origin: main stops admitting it now (it keeps the others). */
export function revokeDesktopNet(origin: string): void {
  asked.delete(origin);
  if (denied.delete(origin)) changed();
  if (!shell?.narrowNet || !admitted.delete(origin)) return;
  void shell.narrowNet([...admitted]).catch(() => undefined);
}

/**
 * Before the net frame is used for `origin`: waits for the declaration. On a shell with live support the origin must
 * be admitted (declared, or granted by the user); otherwise the request is unavailable instead of failing in main.
 */
export async function desktopNetReady(origin: string): Promise<void> {
  await whenDesktopPluginNetDeclared();
  if (desktopNetLive() && !admitted.has(origin)) {
    throw new NetGateError("unavailable", "not admitted by the desktop shell");
  }
}

/** Resolves once the declaration reached the shell (at once on the web, or a shell without plugin support). */
export const whenDesktopPluginNetDeclared = (): Promise<void> => declaration ?? Promise.resolve();

/** Test hook: forget the declaration. */
export function resetDesktopPluginNetForTests(): void {
  declaration = null;
  shell = null;
  admitted = new Set();
  asked.clear();
  denied.clear();
  inFlight.clear();
  listeners.clear();
}
