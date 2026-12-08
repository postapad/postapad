// Plain object config. `root` is pinned from this file's URL because on Windows a
// lowercase-drive cwd ("c:\...") makes vitest load itself twice and every suite fails
// with "Cannot read properties of undefined (reading 'config')".
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export default {
  root: dirname(fileURLToPath(import.meta.url)),
  test: {
    // The tests that drive the real sidecar or server binary run in the rust job (POSTAPAD_BIN set); CI jobs
    // without a binary leave them out instead of failing. Locally they always run (and skip when no binary is built).
    exclude: [
      "**/node_modules/**",
      ...(process.env.CI && !process.env.POSTAPAD_BIN
        ? [
            "packages/sidecar-client/test/conformance.test.ts",
            "packages/sidecar-client/test/sessions.test.ts",
            "packages/sidecar-client/test/sidecar-only.test.ts",
            "apps/web/test/export-verify.test.ts",
            "apps/web/test/remote-conformance.test.ts",
          ]
        : []),
    ],
    include: [
      "packages/*/src/**/*.test.ts",
      "packages/*/test/**/*.test.ts",
      "apps/*/*.test.ts",
      "apps/*/src/**/*.test.ts",
      "apps/*/test/**/*.test.ts",
      "scripts/**/*.test.{ts,mjs}",
      "relay-cf/test/**/*.test.ts",
      "apps/*/scripts/**/*.test.mjs",
    ],
  },
};
