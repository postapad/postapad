import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineConfig, loadEnv, type Plugin } from "vite";
import preact from "@preact/preset-vite";
import { bundledPluginsPlugin } from "./vite-plugin-bundled-plugins.ts";
import { cspPlugin } from "./vite-plugin-csp.ts";
import { noticesPlugin } from "./vite-plugin-notices.ts";
import { normalizeBase, pwaPlugin } from "./vite-plugin-pwa.ts";

// Production is served at the site root (BASE_PATH=/). Manifest id/scope, SW scope and asset URLs all derive from it.
const base = normalizeBase(process.env.BASE_PATH);
// The demo build (npm run build:demo): a copy of the app that keeps nothing and makes no network request.
// Read the way Vite reads it (the environment and .env files), so every place agrees. Only "1" (or nothing) is allowed,
// and never together with the test hooks: a half-demo build must not be made by accident.
const env = loadEnv(process.env.MODE ?? "production", process.cwd(), "VITE_");
const demoValue = process.env.VITE_DEMO ?? env.VITE_DEMO ?? "";
if (demoValue !== "" && demoValue !== "1")
  throw new Error(`VITE_DEMO must be "1" or unset, not "${demoValue}"`);
const demo = demoValue === "1";
if (demo && (process.env.VITE_E2E ?? env.VITE_E2E ?? "") !== "")
  throw new Error("VITE_DEMO cannot be combined with VITE_E2E");

// The hosting file of the app's own domain has no place in a demo that is served inside another site.
const noHostingFile = (): Plugin => {
  let out = "";
  return {
    name: "postapad-demo-no-cname",
    apply: "build",
    configResolved(config) {
      out = resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      rmSync(join(out, "CNAME"), { force: true });
    },
  };
};

export default defineConfig({
  base,
  build: {
    // Fonts are never inlined as data: URIs (font-src is 'self'): KaTeX's smallest font is under the default limit.
    assetsInlineLimit: (file: string) => (file.endsWith(".woff2") ? false : undefined),
    ...(demo ? { outDir: "dist-demo" } : {}),
  },
  plugins: [
    preact(),
    cspPlugin(demo),
    noticesPlugin(),
    bundledPluginsPlugin(demo, (process.env.VITE_E2E ?? env.VITE_E2E ?? "") !== ""),
    pwaPlugin(base, demo),
    ...(demo ? [noHostingFile()] : []),
  ],
});
