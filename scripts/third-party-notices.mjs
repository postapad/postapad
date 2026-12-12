// Builds THIRD_PARTY_NOTICES.txt for the npm packages that ship in the web bundle: the runtime dependencies of
// @postapad/web (transitive, workspace packages excluded) with each package's licence text, plus the bundled font.
// The functions below are pure; `loadNotices` is the only part that reads files.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readLicenseField } from "./lib/license-policy.mjs";
import { collectProductionPackages } from "./lib/production-tree.mjs";

/** Licence texts for packages that ship without a licence file: `<name>@<version>.txt` (scope "/" as "__"). */
export const LICENCE_DIR = "scripts/third-party-licences";

/** Lock key of the workspace whose bundle ships. */
export const WEB_WORKSPACE = "apps/web";

const LICENSE_FILE = /^(licen[sc]e|copying|unlicen[sc]e)([-._].*)?$/i;

/** The licence file of a package from its directory listing (best candidate first), or null. */
export function pickLicenseFile(names) {
  const hits = names.filter((n) => LICENSE_FILE.test(n));
  hits.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));
  return hits[0] ?? null;
}

function rank(name) {
  // Plain "LICENSE" before "LICENSE.md" before variants such as "LICENSE-MIT".
  const lower = name.toLowerCase();
  if (lower === "license" || lower === "licence") return 0;
  if (/^licen[sc]e\.(txt|md)$/.test(lower)) return 1;
  return 2;
}

/** Runtime packages of the web workspace, minus duplicates by name@version. [{ key, name, version, entry }] */
export function shippedPackages(lock) {
  const seen = new Set();
  return collectProductionPackages(lock, [WEB_WORKSPACE]).filter((p) => {
    const id = `${p.name}@${p.version}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** [{ name, version, license }] sorted by name then version, for the About table. */
export function ossList(packages) {
  return packages
    .map((p) => ({ name: p.name, version: p.version, license: p.license }))
    .sort(
      (a, b) =>
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
        (a.version < b.version ? -1 : a.version > b.version ? 1 : 0),
    );
}

const RULE = "=".repeat(72);

/** The notices text. `packages`: [{ name, version, license, text }]; `fontText`: licence of the bundled font. */
export function renderNotices({ packages, fontText }) {
  const sorted = [...packages].sort(
    (a, b) =>
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
      (a.version < b.version ? -1 : a.version > b.version ? 1 : 0),
  );
  const parts = [
    "Postapad third-party notices",
    "",
    "Postapad itself is MIT licensed. The web app bundles the open-source packages listed below",
    "and the bundled fonts (Pretendard Variable, KaTeX math fonts). Each section gives the package, its version, its licence and the",
    "licence text shipped with it.",
  ];
  for (const p of sorted) {
    parts.push("", RULE, `${p.name} ${p.version} (${p.license})`, RULE, "", p.text.trim());
  }
  parts.push(
    "",
    RULE,
    "Bundled fonts: Pretendard Variable (UI font), KaTeX math fonts",
    RULE,
    "",
    fontText.trim(),
    "",
  );
  return parts.join("\n");
}

/**
 * Reads licence texts from `<root>/<lock key>` and returns { packages, text, list }.
 * Throws when a shipped package has no licence file or no licence field (the build must fail, nothing is skipped).
 */
export function loadNotices(root, lock, fs = { existsSync, readdirSync, readFileSync }) {
  const missing = [];
  const packages = [];
  for (const p of shippedPackages(lock)) {
    const dir = join(root, p.key);
    if (!fs.existsSync(dir)) {
      if (p.entry.optional) continue; // an optional package that is not installed here does not ship
      missing.push(`${p.name}@${p.version} (not installed)`);
      continue;
    }
    let manifest = null;
    try {
      manifest = JSON.parse(fs.readFileSync(join(dir, "package.json"), "utf8"));
    } catch {
      manifest = null;
    }
    const license = readLicenseField(manifest) ?? readLicenseField(p.entry);
    const file = pickLicenseFile(fs.readdirSync(dir));
    // A package that ships no licence file can have its text checked in under scripts/third-party-licences/,
    // written from the package's own copyright notice. It is only used when the package has no file of its own.
    const supplied = file
      ? null
      : join(root, LICENCE_DIR, `${p.name.replace("/", "__")}@${p.version}.txt`);
    const text = file
      ? fs.readFileSync(join(dir, file), "utf8")
      : fs.existsSync(supplied)
        ? fs.readFileSync(supplied, "utf8")
        : null;
    if (text === null || !license) {
      missing.push(
        `${p.name}@${p.version} (${text !== null ? "no licence field" : "no licence file"})`,
      );
      continue;
    }
    packages.push({
      name: p.name,
      version: manifest?.version ?? p.version,
      license,
      text,
    });
  }
  if (missing.length > 0) {
    throw new Error(`Third-party notices: missing licence for ${missing.join(", ")}`);
  }
  const fontText = fs.readFileSync(join(root, "apps/web/public/font-licenses.txt"), "utf8");
  return {
    packages,
    list: ossList(packages),
    text: renderNotices({ packages, fontText }),
  };
}

/** Convenience for the build: reads package-lock.json under `root`. */
export function loadNoticesFromRoot(root) {
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  return loadNotices(root, lock);
}
