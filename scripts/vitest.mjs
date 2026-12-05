// Launch vitest with a normalized cwd. On Windows a lowercase drive letter
// ("c:\...", e.g. from VS Code terminals) makes vitest load two module instances
// and every suite fails with "Cannot read properties of undefined (reading 'config')".
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const cwd = process.cwd().replace(/^[a-z]:/, (d) => d.toUpperCase());
const require = createRequire(join(cwd, "package.json"));
const bin = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
const result = spawnSync(process.execPath, [bin, ...process.argv.slice(2)], {
  cwd,
  stdio: "inherit",
});
process.exit(result.status ?? 1);
