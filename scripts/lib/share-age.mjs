// Loads packages/core/src/share/age.ts (encrypted share bundles, docs/SHARE.md) for Node scripts, plus the
// age library's armor helpers. Bundled in memory with esbuild and imported from a data URL, like loadCore
// in debug-json.mjs (the core is TypeScript with extensionless imports).
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL("../..", import.meta.url));

let agePromise;

/** `{ encryptShareBundle, decryptShareBundle, inspectShareAge, ..., armor }` (once per process). */
export function loadShareAge() {
  agePromise ??= (async () => {
    const esbuild = require("esbuild");
    const out = esbuild.buildSync({
      stdin: {
        contents:
          'export * from "./packages/core/src/share/age.ts";\nexport { armor } from "age-encryption";\n',
        resolveDir: ROOT,
        loader: "ts",
      },
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node20",
      write: false,
      logLevel: "silent",
    });
    const code = out.outputFiles[0].text;
    return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  })();
  return agePromise;
}
