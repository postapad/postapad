import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import { cspPlugin } from "./vite-plugin-csp.ts";
import { noticesPlugin } from "./vite-plugin-notices.ts";
import { normalizeBase, pwaPlugin } from "./vite-plugin-pwa.ts";

// Production is served at the site root (BASE_PATH=/). Manifest id/scope, SW scope and asset URLs all derive from it.
const base = normalizeBase(process.env.BASE_PATH);

export default defineConfig({
  base,
  plugins: [preact(), cspPlugin(), noticesPlugin(), pwaPlugin(base)],
});
