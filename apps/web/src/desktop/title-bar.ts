// The desktop window's caption buttons float over the web menubar (the bar is the title bar), so their colours
// follow the app bar colour that the appearance code keeps in <meta name="theme-color">.
import type { DesktopApi } from "../platform";
import "./overlay.css";

const META = 'meta[name="theme-color"]';

/** Sends the bar colour to the shell now and whenever it changes. Safe to call in every kind of window. */
export function startTitleBarSync(api: DesktopApi, doc: Document = document): () => void {
  // Only Windows has the overlay (the other systems keep their own title bar).
  if (api.os === "windows") doc.documentElement.dataset.overlay = "1";
  let last = "";
  const send = (): void => {
    const color = doc.querySelector(META)?.getAttribute("content") ?? "";
    if (color === last || !/^#[0-9a-fA-F]{6}$/.test(color)) return;
    last = color;
    api.window.setTitleBarColor(color).catch(() => undefined);
  };
  send();
  const observer = new MutationObserver(send);
  observer.observe(doc.head, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["content"],
  });
  return () => observer.disconnect();
}
