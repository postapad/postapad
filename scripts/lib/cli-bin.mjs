// Finds the postapad CLI binary for scripts that run it.
//
// Without an explicit path (argument or POSTAPAD_BIN) the binary is always rebuilt first with
// `cargo build -p postapad-cli --locked`. Cargo is incremental, so an up-to-date tree costs
// almost nothing, and a leftover binary from an older source tree is never used.
// An explicit path is taken as given (for example the CI artifact) and no build runs.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export function cliExeName(platform = process.platform) {
  return platform === "win32" ? "postapad.exe" : "postapad";
}

/**
 * @param {object} o
 * @param {string} [o.explicit] path from a script argument
 * @param {string} o.root workspace root (contains Cargo.toml and target/)
 * @param {NodeJS.ProcessEnv} [o.env]
 * @param {string} [o.platform]
 * @param {typeof spawnSync} [o.spawn] injected for tests
 * @param {(p: string) => boolean} [o.exists] injected for tests
 * @returns {string} absolute or root-relative path of an existing binary
 */
export function resolveCliBin({
  explicit,
  root,
  env = process.env,
  platform = process.platform,
  spawn = spawnSync,
  exists = existsSync,
}) {
  const given = explicit ?? env.POSTAPAD_BIN;
  if (given !== undefined && given !== "") {
    if (!exists(given)) throw new Error(`postapad CLI not found at ${given}`);
    return given;
  }

  console.log("postapad CLI: building with cargo build -p postapad-cli --locked");
  const r = spawn("cargo", ["build", "-p", "postapad-cli", "--locked"], {
    cwd: root,
    stdio: "inherit",
  });
  if (r.error?.code === "ENOENT")
    throw new Error(
      "cargo was not found on PATH: install the Rust toolchain (https://rustup.rs) to build the postapad CLI",
    );
  if (r.error) throw new Error(`cannot run cargo: ${r.error.message}`);
  if (r.status !== 0)
    throw new Error(`cargo build -p postapad-cli failed (exit ${r.status ?? r.signal})`);

  const built = join(root, "target", "debug", cliExeName(platform));
  if (!exists(built)) throw new Error(`cargo build succeeded but ${built} is missing`);
  return built;
}
