import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import { cspPlugin } from "./vite-plugin-csp";

export default defineConfig({
  plugins: [preact(), cspPlugin()],
});
