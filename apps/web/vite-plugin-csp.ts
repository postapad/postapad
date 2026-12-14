import type { Plugin } from "vite";
import { NET_FRAME_FILE, cspMeta, netFramePage } from "./csp.ts";
import { cspMetaDemo } from "./csp-demo.ts";

/**
 * Injects the CSP <meta> for production builds, right after `<meta charset>`
 * (charset must stay the first thing in <head>). Falls back to the start of <head>. The demo build gets its own,
 * narrower policy.
 */
export function cspPlugin(demo = false): Plugin {
  return {
    name: "postapad-csp",
    apply: "build", // dev server needs inline HMR scripts; the e2e suite tests the build
    transformIndexHtml: {
      order: "post",
      handler: (html) => {
        const meta = `<meta http-equiv="Content-Security-Policy" content="${demo ? cspMetaDemo() : cspMeta()}" />`;
        const charset = /<meta\s+charset[^>]*>/i;
        if (charset.test(html)) return html.replace(charset, (tag) => `${tag}\n    ${meta}`);
        return html.replace(/<head>/i, `<head>\n    ${meta}`);
      },
    },
    // The net frame page (plugin network traffic, csp.ts NET_FRAME_DIRECTIVES) is an ordinary build file, so the
    // release manifest and the service worker precache pick it up. The demo runs no plugins and has none.
    generateBundle() {
      if (demo) return;
      this.emitFile({ type: "asset", fileName: NET_FRAME_FILE, source: netFramePage() });
    },
  };
}
