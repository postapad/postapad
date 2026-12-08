import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { parseLock, trustedKeyIds, verifyLock } from "./scripts/lib/plugin-lock.mjs";
import { e2ePluginKeyId } from "./scripts/lib/e2e-plugin-key.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/** The key ids this build trusts as "Postapad": the real list, plus the test key in VITE_E2E builds. */
export function buildTrustedKeyIds(e2e: boolean): string[] {
  const real = trustedKeyIds(readFileSync(join(here, "src/plugins/ui/trusted-keys.ts"), "utf8"));
  return e2e ? [...real, e2ePluginKeyId()] : real;
}

/** The checked-in folder with the signed packages the lock pins (written by `npm run plugins:lock`). */
export const BUNDLED_PLUGINS_DIR = join(here, "plugins-bundled");

/**
 * Ships the first-party plugin packages: reads apps/web/plugins.lock.json, takes the packages from the plugins build
 * output (the checked-in apps/web/plugins-bundled folder, or POSTAPAD_PLUGINS_DIR), checks every SHA-256 against the
 * lock and emits them as /plugins/<file> plus /plugins/bundled.json (the lock). Because they are emitted assets they
 * are in the service worker precache and in release.json. Any mismatch or a missing package fails the build. A production build
 * without a Postapad plugin key id skips bundling with one warning (the app then has no bundled plugins). The demo build
 * ships none.
 */
export function bundledPluginsPlugin(demo: boolean, e2e: boolean): Plugin {
  return {
    name: "postapad-bundled-plugins",
    apply: "build",
    generateBundle() {
      if (demo) return;
      if (!e2e && buildTrustedKeyIds(false).length === 0) {
        this.warn(
          "No Postapad plugin signing key is configured (POSTAPAD_PLUGIN_KEY_IDS in src/plugins/ui/trusted-keys.ts is empty), " +
            "so no plugins are bundled in this build and the app ships without the first-party plugins. " +
            "See docs/PLUGINS.md, Bundled plugins, for the steps that turn this on.",
        );
        return;
      }
      const lock = parseLock(readFileSync(join(here, "plugins.lock.json"), "utf8"));
      const dir = resolve(process.env.POSTAPAD_PLUGINS_DIR ?? BUNDLED_PLUGINS_DIR);
      if (!existsSync(dir)) {
        throw new Error(
          `The bundled plugins folder ${dir} does not exist. Run npm run plugins:lock, or set POSTAPAD_PLUGINS_DIR.`,
        );
      }
      const read = (source: string): Buffer | null => {
        try {
          return readFileSync(join(dir, source));
        } catch {
          return null;
        }
      };
      const problems = verifyLock(lock, read);
      if (problems.length > 0) {
        throw new Error(
          `Bundled plugins do not match plugins.lock.json:\n  ${problems.join("\n  ")}\nRun npm run plugins:lock if the new packages are intended.`,
        );
      }
      for (const p of lock.plugins) {
        this.emitFile({ type: "asset", fileName: `plugins/${p.source}`, source: read(p.source)! });
      }
      this.emitFile({
        type: "asset",
        fileName: "plugins/bundled.json",
        source: JSON.stringify(lock, null, 2) + "\n",
      });
    },
  };
}
