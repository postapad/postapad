import { render } from "preact";
import { OfflineBadge } from "./OfflineBadge";
import { registerOffline, requestPersistentStorage } from "./offline";

/**
 * Starts the PWA layer: offline cache registration, its status badge (own mount point, so the shell layout is not
 * involved) and the persistent-storage request. The app is edit-capable from the first load, so it asks right away.
 */
export function startPwa(): void {
  const mount = document.createElement("div");
  mount.id = "pwa-status";
  document.body.appendChild(mount);
  render(<OfflineBadge />, mount);
  void registerOffline();
  void requestPersistentStorage();
}
