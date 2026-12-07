// First import of main.tsx: in the demo build, replaces the page's browser stores before any module reads them.
// A normal build removes everything below (the flag is a build-time constant).
import { installShims } from "./shims";
import { demoParams } from "./flags";
import { initialLocalStorage } from "./seed";

if (import.meta.env.VITE_DEMO === "1") {
  try {
    installShims({ local: initialLocalStorage(demoParams()) });
  } catch (err) {
    // Nothing may start on the real stores: say so plainly, tell the page around, and stop the app from loading.
    const message = err instanceof Error ? err.message : "The demo could not start.";
    document.addEventListener("DOMContentLoaded", () => {
      document.body.textContent = message;
    });
    try {
      window.parent.postMessage(
        { type: "postapad-demo", event: "error", message },
        window.location.origin,
      );
    } catch {
      /* no page around */
    }
    throw err;
  }
}
