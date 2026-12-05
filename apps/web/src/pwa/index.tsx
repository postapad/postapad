import { render } from "preact";
import { OfflineBadge } from "./OfflineBadge";
import { registerOffline } from "./offline";

/**
 * Starts the PWA layer: offline cache registration, its status badge (own mount point, so the shell layout is not
 * involved). The persistent-storage request is made at the first note save (editor/binding.ts).
 */
export function startPwa(): void {
  const mount = document.createElement("div");
  mount.id = "pwa-status";
  document.body.appendChild(mount);
  render(<OfflineBadge />, mount);
  void registerOffline();
}
