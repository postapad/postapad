import { registerOffline } from "./offline";

/**
 * Starts the PWA layer: offline cache registration. Its status badge is a row at the bottom of the sidebar
 * (notes/Sidebar.tsx). The persistent-storage request is made at the first note save (editor/binding.ts).
 */
export function startPwa(): void {
  void registerOffline();
}
