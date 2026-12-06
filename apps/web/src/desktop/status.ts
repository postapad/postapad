// What the desktop shell reports about the storage engine and the vault folder, for the status banner.
// Not persisted. `engine` is `down` while the sidecar restarts (the link is closed until it is up again).
import type { SidecarLink, VaultStatus } from "@postapad/sidecar-client";

export interface DesktopStatus {
  engine: "up" | "down" | "dead";
  vault: VaultStatus["vault"];
  watcher: VaultStatus["watcher"];
}

let status: DesktopStatus = { engine: "up", vault: "ok", watcher: "ok" };
const listeners = new Set<() => void>();

function set(patch: Partial<DesktopStatus>): void {
  const next = { ...status, ...patch };
  if (
    next.engine === status.engine &&
    next.vault === status.vault &&
    next.watcher === status.watcher
  )
    return;
  status = next;
  for (const fn of [...listeners]) fn();
}

export const getDesktopStatus = (): DesktopStatus => status;
export function subscribeDesktopStatus(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Follows a link: its up/down state and the `status` frames of the vault. Returns the way to stop. */
export function trackLink(link: SidecarLink): () => void {
  set({
    engine: link.state,
    ...(link.status ? { vault: link.status.vault, watcher: link.status.watcher } : {}),
  });
  const offState = link.onState((state) => set({ engine: state }));
  const offStatus = link.onStatus((s) => set({ vault: s.vault, watcher: s.watcher }));
  return () => {
    offState();
    offStatus();
  };
}

/** The hello of a connection says when the vault is read-only from the start (no status frame needed). */
export function noteVaultReadOnly(readOnly: boolean): void {
  if (readOnly) set({ vault: "read-only" });
}

export function resetDesktopStatusForTests(): void {
  status = { engine: "up", vault: "ok", watcher: "ok" };
  listeners.clear();
}
