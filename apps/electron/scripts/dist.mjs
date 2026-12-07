// Builds the unsigned desktop installers for the platform this runs on: Rust binary (release), web app, shell
// bundles, then electron-builder. Nothing is published.
// Usage: node scripts/dist.mjs <win|mac|linux> [--arch x64|arm64]
//   win    release/Postapad-Setup-<version>.exe
//   mac    release/Postapad-<version>-mac-<arch>.dmg
//   linux  release/Postapad-<version>-linux-x86_64.AppImage, Postapad-<version>-linux-amd64.deb and
//          Postapad-<version>-linux-x86_64.rpm
// The Rust binary is built for the host (target/release); POSTAPAD_RUST_TARGET builds another target triple.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const app = join(here, "..");
const root = join(app, "..", "..");

const PLATFORMS = {
  win: { node: "win32", builder: "--win", exe: "postapad.exe" },
  mac: { node: "darwin", builder: "--mac", exe: "postapad" },
  linux: { node: "linux", builder: "--linux", exe: "postapad" },
};

/** Rust target triple to build, or null for the host build in target/release. */
export function rustTarget(override) {
  return override ? override : null;
}

function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) {
    console.error(`failed: ${cmd} ${args.join(" ")}`);
    process.exit(r.status ?? 1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [name, ...rest] = process.argv.slice(2);
  const p = PLATFORMS[name];
  if (!p) {
    console.error("usage: node scripts/dist.mjs <win|mac|linux> [--arch x64|arm64]");
    process.exit(2);
  }
  if (process.platform !== p.node) {
    console.error(`dist ${name} must run on ${p.node} (this is ${process.platform}).`);
    process.exit(1);
  }
  const archIdx = rest.indexOf("--arch");
  const arch = archIdx >= 0 ? rest[archIdx + 1] : process.arch;
  if (arch !== "x64" && arch !== "arm64") {
    console.error(`unsupported architecture: ${String(arch)}`);
    process.exit(2);
  }
  const target = rustTarget(process.env.POSTAPAD_RUST_TARGET);
  if (target === null && arch !== process.arch) {
    console.error(`building for ${arch} on a ${process.arch} host needs POSTAPAD_RUST_TARGET.`);
    process.exit(2);
  }

  const cargo = ["build", "--release", "--locked", "-p", "postapad-cli"];
  run("cargo", target ? [...cargo, "--target", target] : cargo, root);
  const bin = join(root, "target", ...(target ? [target] : []), "release", p.exe);
  if (!existsSync(bin)) {
    console.error(`${bin} is missing after the cargo build.`);
    process.exit(1);
  }
  // electron-builder copies dist/sidecar/<arch>/ to resources/bin/.
  const staged = join(app, "dist", "sidecar", arch);
  rmSync(join(app, "dist", "sidecar"), { recursive: true, force: true });
  mkdirSync(staged, { recursive: true });
  copyFileSync(bin, join(staged, p.exe));
  if (name !== "win") chmodSync(join(staged, p.exe), 0o755);

  run("npm", ["run", "build", "-w", "@postapad/web"], root);
  run("npm", ["run", "build", "-w", "@postapad/electron"], root);
  run("npm", ["run", "build:web", "-w", "@postapad/electron"], root);
  run("npx", ["electron-builder", p.builder, `--${arch}`, "--publish", "never"], app);
}
