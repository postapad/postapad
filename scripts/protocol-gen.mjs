// Regenerates packages/protocol/src/gen/ from the Rust crate postapad-protocol (needs cargo).
// The same cargo test, run without the variable, fails when the committed files are stale.
import { spawnSync } from "node:child_process";

const result = spawnSync(
  "cargo",
  ["test", "--locked", "-p", "postapad-protocol", "--test", "generated_ts"],
  { stdio: "inherit", env: { ...process.env, POSTAPAD_PROTOCOL_GEN: "write" }, shell: false },
);
process.exit(result.status ?? 1);
