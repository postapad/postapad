#!/usr/bin/env node
// Lists the production (runtime) npm dependencies of every workspace with their licenses,
// and exits non-zero if any license is outside the allowlist (permissive licenses only).
// Reads node_modules/<pkg>/package.json when installed, falling back to the lock entry.
// Run from the repo root: `npm run licenses:check`.

import { readFile, access } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ALLOWED_LICENSES, isLicenseAllowed, readLicenseField } from "./lib/license-policy.mjs";
import { collectProductionPackages } from "./lib/production-tree.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function installedManifest(pkgDir) {
  const path = join(pkgDir, "package.json");
  try {
    await access(path);
  } catch {
    return null;
  }
  return readJson(path);
}

function pad(text, width) {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

async function main() {
  const lock = await readJson(join(repoRoot, "package-lock.json"));
  const packages = collectProductionPackages(lock);

  const rows = [];
  for (const pkg of packages) {
    const manifest = (await installedManifest(join(repoRoot, pkg.key))) ?? pkg.entry;
    const license = readLicenseField(manifest) ?? readLicenseField(pkg.entry);
    const version = manifest.version ?? pkg.version;
    const allowed = license !== null && isLicenseAllowed(license);
    rows.push({ name: pkg.name, version, license: license ?? "(none)", allowed });
  }

  const headers = { name: "name", version: "version", license: "license" };
  const nameWidth = Math.max(headers.name.length, ...rows.map((r) => r.name.length));
  const versionWidth = Math.max(headers.version.length, ...rows.map((r) => r.version.length));
  const licenseWidth = Math.max(headers.license.length, ...rows.map((r) => r.license.length));

  const line = (name, version, license, status) =>
    `${pad(name, nameWidth)}  ${pad(version, versionWidth)}  ${pad(license, licenseWidth)}  ${status}`;

  console.log(
    `Production dependencies (${rows.length}), allowlist: ${ALLOWED_LICENSES.join(", ")}`,
  );
  console.log("");
  console.log(line(headers.name, headers.version, headers.license, "status"));
  console.log(
    line("-".repeat(nameWidth), "-".repeat(versionWidth), "-".repeat(licenseWidth), "------"),
  );
  for (const row of rows) {
    console.log(line(row.name, row.version, row.license, row.allowed ? "ok" : "NOT ALLOWED"));
  }

  const failures = rows.filter((row) => !row.allowed);
  console.log("");
  if (failures.length > 0) {
    console.error(`License check FAILED: ${failures.length} package(s) not on the allowlist:`);
    for (const row of failures) {
      console.error(`  - ${row.name}@${row.version}: ${row.license}`);
    }
    console.error(
      "Copyleft or unknown licenses need explicit user approval (see the license policy).",
    );
    process.exitCode = 1;
  } else {
    console.log(`License check passed: all ${rows.length} production dependencies are allowed.`);
  }
}

main().catch((error) => {
  console.error(`License check error: ${error.message}`);
  process.exitCode = 2;
});
