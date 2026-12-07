import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
// @ts-expect-error plain .mjs script without type declarations (runs in Node only)
import { loadNoticesFromRoot } from "../../scripts/third-party-notices.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const VIRTUAL = "virtual:oss-list";
const RESOLVED = "\0" + VIRTUAL;
export const NOTICES_FILE = "THIRD_PARTY_NOTICES.txt";

interface Loaded {
  text: string;
  list: { name: string; version: string; license: string }[];
}

/**
 * Third-party notices of the npm packages that ship in the web bundle: emits THIRD_PARTY_NOTICES.txt as a build
 * asset and serves `virtual:oss-list` (name, version, licence) for the About dialog. The build fails when a shipped
 * package has no licence file. No version, commit or time is added here (hash-stable chunks).
 */
export function noticesPlugin(): Plugin {
  let loaded: Loaded | null = null;
  const load = (): Loaded => (loaded ??= loadNoticesFromRoot(join(here, "../..")) as Loaded);
  return {
    name: "postapad-notices",
    resolveId(id) {
      return id === VIRTUAL ? RESOLVED : null;
    },
    load(id) {
      return id === RESOLVED ? `export default ${JSON.stringify(load().list)};` : null;
    },
    buildStart() {
      if (this.environment?.mode === "build") {
        this.emitFile({ type: "asset", fileName: NOTICES_FILE, source: load().text });
      }
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.split("?")[0]?.endsWith("/" + NOTICES_FILE)) {
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.end(load().text);
        } else next();
      });
    },
  };
}
