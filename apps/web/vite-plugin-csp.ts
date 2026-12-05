import type { Plugin } from "vite";
import { cspMeta } from "./csp";

/** Injects the CSP as the first <meta> in <head> for production builds. */
export function cspPlugin(): Plugin {
  return {
    name: "postapad-csp",
    apply: "build", // dev server needs inline HMR scripts; the e2e suite tests the build
    transformIndexHtml: {
      order: "post",
      handler: () => [
        {
          tag: "meta",
          attrs: { "http-equiv": "Content-Security-Policy", content: cspMeta() },
          injectTo: "head-prepend",
        },
      ],
    },
  };
}
