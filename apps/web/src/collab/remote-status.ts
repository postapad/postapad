// What the page knows about the remote vault it runs on, if any: which one the tab chose (kept in sessionStorage, like
// the profile), how the connection is doing and how the vault may be used. Light on purpose: the banner, the switcher and
// the startup code all read it; the connection itself lives in remote-open.ts.
import { useEffect, useState } from "preact/hooks";
import { isPeerUrl, listPeerVaults, peerDeviceOf } from "../storage/peer-vaults";
import type { ConnectionState, RemoteErrorCode } from "../storage/remote-backend";
import type { ConnectErrorId } from "./connect-flow";

/** The tab's chosen remote vault (sessionStorage): survives a reload, not a new tab. */
export const REMOTE_CHOICE_KEY = "postapad:remote-open";

export interface RemoteChoice {
  readonly url: string;
  readonly vault: string;
}

function session(): Storage | undefined {
  try {
    return globalThis.sessionStorage;
  } catch {
    return undefined;
  }
}

export function readRemoteChoice(): RemoteChoice | null {
  try {
    const raw = session()?.getItem(REMOTE_CHOICE_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<RemoteChoice> | null;
    return typeof v?.url === "string" && typeof v.vault === "string"
      ? { url: v.url, vault: v.vault }
      : null;
  } catch {
    return null;
  }
}

export function writeRemoteChoice(choice: RemoteChoice | null): void {
  try {
    if (choice) session()?.setItem(REMOTE_CHOICE_KEY, JSON.stringify(choice));
    else session()?.removeItem(REMOTE_CHOICE_KEY);
  } catch {
    /* the choice is then not kept over a reload */
  }
}

export interface RemoteStatus {
  /** The page runs on a remote vault. */
  readonly active: boolean;
  readonly url: string | null;
  readonly vault: string | null;
  readonly state: ConnectionState;
  /** The connection ended for good (removed, unknown device, ...). */
  readonly ended: RemoteErrorCode | null;
  readonly readOnly: boolean;
  readonly role: string | null;
  /** The chosen vault could not be opened at startup; the page runs on local notes. */
  readonly startFailed: { readonly vault: string; readonly error: ConnectErrorId } | null;
  /** Changes whenever a "Try now" was pressed, so the banner can show that something is being tried. */
  readonly tries: number;
}

export const NO_REMOTE: RemoteStatus = {
  active: false,
  url: null,
  vault: null,
  state: "closed",
  ended: null,
  readOnly: false,
  role: null,
  startFailed: null,
  tries: 0,
};

let status: RemoteStatus = NO_REMOTE;
const listeners = new Set<() => void>();
let retry: (() => void) | null = null;

export const getRemoteStatus = (): RemoteStatus => status;

export function setRemoteStatus(patch: Partial<RemoteStatus>): void {
  status = { ...status, ...patch };
  listeners.forEach((fn) => {
    fn();
  });
}

/** The open connection registers how to retry at once; the banner and the browser's `online` event call it. */
export function setRetryHandler(fn: (() => void) | null): void {
  retry = fn;
}

export function retryRemoteNow(): void {
  if (!retry) return;
  setRemoteStatus({ tries: status.tries + 1 });
  retry();
}

/** On a remote vault, writes wait while the vault is read-only for this device or the server cannot be reached. */
export function remoteBlocksWrites(): boolean {
  return status.active && (status.readOnly || status.state !== "open");
}

export function subscribeRemoteStatus(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useRemoteStatus(): RemoteStatus {
  const [s, setS] = useState(status);
  useEffect(() => {
    const fn = (): void => setS(status);
    listeners.add(fn);
    fn();
    return () => {
      listeners.delete(fn);
    };
  }, []);
  return s;
}

/** `vault` on `host` (the address without its scheme). */
export function remoteVaultParts(url: string, vault: string): { vault: string; host: string } {
  if (isPeerUrl(url)) {
    const id = peerDeviceOf(url);
    return { vault, host: listPeerVaults().find((r) => r.deviceId === id)?.deviceName ?? id };
  }
  try {
    return { vault, host: new URL(url).host };
  } catch {
    return { vault, host: url };
  }
}
