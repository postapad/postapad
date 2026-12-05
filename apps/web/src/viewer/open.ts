// Opens an attachment in a separate viewer window. `window.open` runs synchronously inside the user's click, key or
// menu handler (popup blockers allow only that); the viewer page then reads the attachment from storage itself.
import { viewerUrl, type ViewerTarget } from "./route";

/** Opens the viewer for `target`. Returns false when the browser refused the window. */
export function openAttachmentViewer(target: ViewerTarget): boolean {
  const base = new URL(import.meta.env.BASE_URL, window.location.origin).toString();
  const w = window.open(viewerUrl(base, target), "_blank", "popup=yes,width=960,height=720");
  if (!w) return false;
  try {
    w.opener = null; // the viewer needs nothing from this window
  } catch {
    // cross-origin guard; nothing to do
  }
  return true;
}
