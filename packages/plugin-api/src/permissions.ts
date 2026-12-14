// Permission model (docs/PLUGINS.md section 4).
import { hasControlChars } from "./util";

export const PERMISSIONS = [
  "notes.read",
  "notes.read.text",
  "items.write",
  "notes.create",
  "notes.append",
  "storage",
  "editor.activity",
  "ai",
  "ledger.head",
  "net",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export interface PermissionInfo {
  /** Granted without a prompt (still listed in the install dialog). */
  implicit: boolean;
  /** Shown with a "sensitive" mark in the install and update dialogs. */
  sensitive: boolean;
  /** Takes effect only after the app reloads (the connect lock is fixed at startup). */
  needsReload: boolean;
  /** API version that introduced the permission. */
  since: string;
}

export const PERMISSION_INFO: Readonly<Record<Permission, PermissionInfo>> = {
  "notes.read": { implicit: false, sensitive: false, needsReload: false, since: "1.0" },
  "notes.read.text": { implicit: false, sensitive: true, needsReload: false, since: "1.0" },
  "items.write": { implicit: false, sensitive: false, needsReload: false, since: "1.0" },
  "notes.create": { implicit: false, sensitive: false, needsReload: false, since: "1.0" },
  "notes.append": { implicit: false, sensitive: false, needsReload: false, since: "1.1" },
  storage: { implicit: true, sensitive: false, needsReload: false, since: "1.0" },
  "editor.activity": { implicit: false, sensitive: false, needsReload: false, since: "1.0" },
  ai: { implicit: false, sensitive: false, needsReload: false, since: "1.0" },
  "ledger.head": { implicit: false, sensitive: false, needsReload: false, since: "1.0" },
  net: { implicit: false, sensitive: true, needsReload: true, since: "1.0" },
};

export function isPermission(value: unknown): value is Permission {
  return typeof value === "string" && (PERMISSIONS as readonly string[]).includes(value);
}

/**
 * A network origin a plugin may reach through the host broker: `https://host[:port]`, lower case, no
 * path, query, fragment, user info or wildcard; `http` only for `localhost` and `127.0.0.1`.
 */
export function isNetOrigin(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 253 + 16) return false;
  const m = /^(https?):\/\/([a-z0-9.-]+)(?::([1-9]\d{0,4}))?$/.exec(value);
  if (!m) return false;
  const [, scheme, host, port] = m;
  if (port !== undefined && Number(port) > 65535) return false;
  const local = host === "localhost" || host === "127.0.0.1";
  if (scheme === "http" && !local) return false;
  if (local) return true;
  const labels = host!.split(".");
  if (labels.length < 2) return false;
  return labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l));
}

/** The origin part of an absolute http(s) URL, lower-cased; null when the URL is not usable. */
export function originOf(url: string): string | null {
  const m = /^(https?):\/\/([^/?#@\s]+)(?:[/?#]|$)/i.exec(url);
  if (!m) return null;
  let authority = m[2]!.toLowerCase();
  if (m[1]!.toLowerCase() === "https" && authority.endsWith(":443"))
    authority = authority.slice(0, -4);
  if (m[1]!.toLowerCase() === "http" && authority.endsWith(":80"))
    authority = authority.slice(0, -3);
  const origin = `${m[1]!.toLowerCase()}://${authority}`;
  return isNetOrigin(origin) ? origin : null;
}

/** What the user granted on this device (kept in app-meta, revocable in Settings > Plugins). */
export interface PluginGrant {
  pluginId: string;
  /** Plugin version the user consented to. */
  version: string;
  permissions: Permission[];
  net: string[];
}

export interface ConsentRequest {
  /** Prompted permissions the plugin asks for that the grant does not cover. */
  permissions: Permission[];
  /** Network origins not covered by the grant. */
  net: string[];
}

/**
 * What the user still has to approve before the plugin may run. Empty lists mean no prompt: either the
 * grant covers everything or only implicit permissions are asked for. Shrinking never needs consent.
 */
export function pendingConsent(
  requested: { permissions: readonly Permission[]; net: readonly string[] },
  grant: Pick<PluginGrant, "permissions" | "net"> | undefined,
): ConsentRequest {
  const granted = new Set(grant?.permissions ?? []);
  const grantedNet = new Set(grant?.net ?? []);
  return {
    permissions: requested.permissions.filter(
      (p) => !PERMISSION_INFO[p].implicit && !granted.has(p),
    ),
    net: requested.net.filter((o) => !grantedNet.has(o)),
  };
}

export function needsConsent(
  requested: { permissions: readonly Permission[]; net: readonly string[] },
  grant: Pick<PluginGrant, "permissions" | "net"> | undefined,
): boolean {
  const c = pendingConsent(requested, grant);
  return c.permissions.length > 0 || c.net.length > 0;
}

/**
 * Permissions in force: requested by the manifest AND (implicit OR granted). A grant never adds a
 * permission the current manifest dropped. Network origins likewise.
 */
export function effectivePermissions(
  requested: { permissions: readonly Permission[]; net: readonly string[] },
  grant: Pick<PluginGrant, "permissions" | "net"> | undefined,
): { permissions: Set<Permission>; net: Set<string> } {
  const granted = new Set(grant?.permissions ?? []);
  const permissions = new Set(
    requested.permissions.filter((p) => PERMISSION_INFO[p].implicit || granted.has(p)),
  );
  const grantedNet = new Set(grant?.net ?? []);
  const net = permissions.has("net")
    ? new Set(requested.net.filter((o) => grantedNet.has(o)))
    : new Set<string>();
  return { permissions, net };
}

/**
 * The `net` origin that a socket URL needs: `wss://host[:port]` on `https://host[:port]`, and `ws://` only for
 * `localhost` / `127.0.0.1` on `http://`. A path and query are allowed, user info and fragments are not. Null when the
 * URL is not usable.
 */
export function socketOrigin(url: string): string | null {
  if (url.length > 4096 || /\s/.test(url) || hasControlChars(url)) return null;
  const m = /^(wss|ws):(\/\/[^/?#@]+(?:[/?][^#]*)?)$/.exec(url);
  if (!m) return null;
  const origin = originOf(`${m[1] === "wss" ? "https" : "http"}:${m[2]!}`);
  // Plain ws is only for a local server, whatever the grant says.
  if (origin && m[1] === "ws" && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))
    return null;
  return origin;
}

/**
 * The origin a user typed for a `netUser` slot, in the form `net` lists it, or null when it is not acceptable: a path,
 * query, fragment, user info, wildcard, or a plain `http` / `ws` address that is not `localhost` / `127.0.0.1`.
 * `wss://` stands for `https://`, and `ws://` on loopback for `http://`. Scheme and host come back in lower case.
 */
export function normalizeUserOrigin(input: unknown): string | null {
  if (typeof input !== "string" || input.length > 300) return null;
  const m = /^(https|wss|http|ws):\/\/([A-Za-z0-9.-]+(?::\d{1,5})?)$/i.exec(input.trim());
  if (!m) return null;
  // Scheme and host are case-insensitive; the stored and compared form is lower case.
  const wire = m[1]!.toLowerCase();
  const scheme = wire === "https" || wire === "wss" ? "https" : "http";
  return originOf(`${scheme}://${m[2]!.toLowerCase()}`);
}
