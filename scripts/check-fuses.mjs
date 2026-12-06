// Reads the fuse wire of the packaged Postapad.exe and fails unless every fuse listed under
// `electronFuses` in apps/electron/electron-builder.yml has the configured value.
// Usage: node scripts/check-fuses.mjs [path/to/Postapad.exe]
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FuseV1Options, getCurrentFuseWire } from "@electron/fuses";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const configPath = join(root, "apps", "electron", "electron-builder.yml");

/** The `electronFuses:` block as { name: boolean } (flat `key: true|false` lines, no YAML dependency). */
export function parseFuses(yaml) {
  const out = {};
  let inBlock = false;
  for (const line of yaml.replace(/\r\n/g, "\n").split("\n")) {
    if (/^electronFuses:\s*$/.test(line)) {
      inBlock = true;
      continue;
    }
    if (!inBlock) continue;
    const m = /^ {2}(\w+):\s*(true|false)\s*(#.*)?$/.exec(line);
    if (m) out[m[1]] = m[2] === "true";
    else if (line.trim() !== "" && !/^\s*#/.test(line)) break;
  }
  return out;
}

/** Problems found comparing the wanted fuses with the wire (an empty list means they match). */
export function compareFuses(wanted, wire) {
  const problems = [];
  if (Object.keys(wanted).length === 0) problems.push("no electronFuses found in the config");
  for (const [name, on] of Object.entries(wanted)) {
    const id = FuseV1Options[name.charAt(0).toUpperCase() + name.slice(1)];
    if (id === undefined) {
      problems.push(`${name}: unknown fuse`);
      continue;
    }
    const actual = wire[id] === 49; // "1"
    if (wire[id] !== 48 && wire[id] !== 49) problems.push(`${name}: not set (${wire[id]})`);
    else if (actual !== on) problems.push(`${name}: expected ${on}, found ${actual}`);
  }
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const exe =
    process.argv[2] ?? join(root, "apps", "electron", "release", "win-unpacked", "Postapad.exe");
  const wanted = parseFuses(readFileSync(configPath, "utf8"));
  const problems = compareFuses(wanted, await getCurrentFuseWire(exe));
  if (problems.length) {
    console.error(`Fuse check failed for ${exe}:\n- ${problems.join("\n- ")}`);
    process.exit(1);
  }
  console.log(`Fuse check ok: ${Object.keys(wanted).length} fuses match ${configPath}`);
}
