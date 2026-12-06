// Builds the unsigned Windows installer: Rust binary (release), web app, shell bundles, then electron-builder.
// Output: apps/electron/release/Postapad-Setup-<version>.exe. Nothing is published.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const shell = process.platform === "win32";

function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", shell });
  if (r.status !== 0) {
    console.error(`failed: ${cmd} ${args.join(" ")}`);
    process.exit(r.status ?? 1);
  }
}

if (process.platform !== "win32") {
  console.error("dist:win builds the Windows installer and must run on Windows.");
  process.exit(1);
}
run("cargo", ["build", "--release", "--locked", "-p", "postapad-cli"], root);
if (!existsSync(join(root, "target", "release", "postapad.exe"))) {
  console.error("target/release/postapad.exe is missing after the cargo build.");
  process.exit(1);
}
run("npm", ["run", "build", "-w", "@postapad/web"], root);
run("npm", ["run", "build", "-w", "@postapad/electron"], root);
run("npm", ["run", "build:web", "-w", "@postapad/electron"], root);
run("npx", ["electron-builder", "--win", "nsis", "--x64", "--publish", "never"], join(here, ".."));
