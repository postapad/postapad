// Keeps the network blocked by the browser itself except for the origins the user opted into. The static CSP
// (csp.ts) must allow https: in connect-src because a static host cannot know which AI endpoint a user picks.
// At startup, before any feature runs, a second policy `connect-src 'self' <admitted origins>` is added; a
// document enforces every policy it has, so only origins named in both can be reached. With AI and git backup off
// nothing but the own origin is admitted. A policy cannot be removed or widened: an endpoint added later needs a reload
// (needsReloadFor tells the settings UI). Every opt-in feature adds its origins through one registry, so there
// is never a second, competing lock.
import { aiConnectOrigins, webSearchOrigins, type AiPlatform } from "@postapad/core";
import { detectDesktop } from "../platform";
import { getSettings, subscribeSettings } from "../settings/store";
import { gitOriginWanted } from "../git/origin-flag";
import { GITHUB_API_ORIGIN } from "./github";
import { enabledRelayOrigins } from "./relay/origins";
import { pluginConnectOrigins } from "../plugins/net-origins";
import { shellAllowsRelay } from "../platform/shell-features";
import { remoteServerUrls } from "../storage/remote-vaults";
import { serverConnectOrigins } from "./server/origins";

type Origins = () => string[];

const features = new Map<string, Origins>();
const listeners = new Set<() => void>();
let admitted: ReadonlySet<string> | null = null;

/** Adds (or replaces) the origins an opt-in feature may contact, as a function of its current settings. */
export function registerConnectOrigins(feature: string, origins: Origins): void {
  features.set(feature, origins);
  if (admitted) listeners.forEach((fn) => fn());
}

/** Origins all registered features want right now (sorted, unique). */
export function connectOrigins(): string[] {
  const all = new Set<string>();
  for (const fn of features.values()) for (const o of fn()) all.add(o);
  return [...all].sort();
}

/** Policy text for a set of origins. */
export function connectLockPolicy(origins: readonly string[]): string {
  return `connect-src 'self'${origins.map((o) => ` ${o}`).join("")}`;
}

/** Adds the lock to this document, once, admitting what the registry lists at this moment. */
export function lockConnect(): void {
  if (admitted || typeof document === "undefined") return;
  const origins = connectOrigins();
  const meta = document.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = connectLockPolicy(origins);
  meta.dataset.postapad = "connect-lock";
  document.head.append(meta);
  admitted = new Set(origins);
  listeners.forEach((fn) => fn());
}

/** The lock is active. */
export const connectLocked = (): boolean => admitted !== null;

/** True when the lock is active and this origin was not admitted at startup: the page must reload first. */
export function needsReloadFor(origin: string): boolean {
  return admitted !== null && !admitted.has(origin);
}

export function subscribeConnectLock(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Call at startup, before anything can make a request. */
export function startConnectLock(platform?: AiPlatform): void {
  const kind: AiPlatform = platform ?? (detectDesktop(globalThis) ? "desktop" : "web");
  registerConnectOrigins("ai", () => aiConnectOrigins(getSettings().ai, kind));
  // The AI web search server (SearXNG, Settings > AI > Web search) is a second opt-in origin: admitted only while web
  // search is on and an address is set, at startup like a provider (a new address needs a reload). On the desktop main
  // makes the request, so the page admits nothing there.
  registerConnectOrigins("web-search", () =>
    kind === "web" ? webSearchOrigins(getSettings().ai, "web") : [],
  );
  // The git backup calls the GitHub API from the page on the web only; on the desktop main makes those calls. The
  // origin is admitted only while a repository is connected (a startup flag, like AI's configured servers), so script
  // that gets into the page cannot post note text to GitHub with its own token. Connecting needs a reload first.
  if (kind === "web")
    registerConnectOrigins("git", () => (gitOriginWanted() ? [GITHUB_API_ORIGIN] : []));
  // Relay servers (Settings > Sharing > Relays): only the enabled relays' wss: origins
  // (and loopback ws:) are admitted, never a whole scheme. A relay added later needs a reload.
  registerConnectOrigins("relay", enabledRelayOrigins);
  // Postapad servers (remote vaults): only the servers the user added, each with its https: (or loopback http:) origin
  // for `/v1/info` and the matching wss: (ws:) origin for the link. A server added later needs a reload. Like relays,
  // only on a shell that lets the page open sockets (the shell's filter admits wss:, https: and loopback).
  registerConnectOrigins("server", () =>
    shellAllowsRelay() ? serverConnectOrigins(remoteServerUrls()) : [],
  );
  // Plugins with the `net` permission: the origins the user granted to enabled plugins (a startup memory, like git's).
  // The page makes these requests on the desktop too, where the shell's request filter admits the same origins once
  // the page declares them (plugins/desktop-net.ts); a shell without plugin support admits none, so none here either.
  const pluginsHere = kind === "web" || detectDesktop(globalThis)?.plugins !== undefined;
  registerConnectOrigins("plugins", () => (pluginsHere ? pluginConnectOrigins() : []));
  lockConnect();
  subscribeSettings(() => listeners.forEach((fn) => fn()));
}

/** Test hook: forget the lock state and every registered feature. */
export function resetConnectLockForTests(): void {
  features.clear();
  listeners.clear();
  admitted = null;
}
