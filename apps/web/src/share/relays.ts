// The user's relay list (Settings > Sharing), read from and written to the settings store. A relay is configuration,
// never a constant in code; none exists until the user adds one, and an added relay stays off until switched on. Only
// enabled relays are admitted by the connect lock, and only on a desktop shell new enough to allow relay sockets.
import type { RelaySetting } from "@postapad/core";
import { MAX_RELAYS } from "@postapad/core";
import { parseRelayUrl } from "../net/relay/origins";
import { shellAllowsRelay } from "../platform/shell-features";
import { getSettings, setSettings } from "../settings/store";
import { relayTokens } from "./relay-tokens";

/** The address as kept: the browser's canonical form of a valid relay address, or null. */
export function normalizeRelayInput(raw: string): string | null {
  const u = parseRelayUrl(raw.trim());
  return u ? u.href : null;
}

/** Host and port of a relay address, for "Connect to <host>?" and the list. */
export function relayHost(url: string): string {
  return parseRelayUrl(url)?.host ?? url;
}

export function relayList(): readonly RelaySetting[] {
  return getSettings().share.relays;
}

/** Addresses of the enabled relays (the connect lock's source). Empty on a shell that blocks relay sockets. */
export function enabledRelayUrls(): string[] {
  if (!shellAllowsRelay()) return [];
  return relayList()
    .filter((r) => r.enabled && parseRelayUrl(r.url) !== null)
    .map((r) => r.url);
}

export type AddRelayResult = "added" | "invalid" | "duplicate" | "full";

/** Adds a relay, switched off. */
export function addRelay(raw: string): AddRelayResult {
  const url = normalizeRelayInput(raw);
  if (!url) return "invalid";
  const list = relayList();
  if (list.some((r) => r.url === url)) return "duplicate";
  if (list.length >= MAX_RELAYS) return "full";
  setSettings({ share: { relays: [...list, { url, enabled: false }] } });
  return "added";
}

export function setRelayEnabled(url: string, enabled: boolean): void {
  setSettings({
    share: { relays: relayList().map((r) => (r.url === url ? { ...r, enabled } : r)) },
  });
}

/** Removes a relay from the list, and its access token from this device. Pairs made over it stay. */
export function removeRelay(url: string): void {
  setSettings({ share: { relays: relayList().filter((r) => r.url !== url) } });
  void relayTokens()
    .remove(url)
    .catch(() => undefined);
}

/** Hosts the user already agreed to contact in this page's lifetime ("Connect to <host>?" is asked once each). */
const confirmedHosts = new Set<string>();
export const hostConfirmed = (url: string): boolean => confirmedHosts.has(relayHost(url));
export const confirmHost = (url: string): void => void confirmedHosts.add(relayHost(url));
