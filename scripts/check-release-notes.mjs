// Checks that every workspace package has a release-notes.json whose newest
// entry matches the package.json version, with non-empty en and ko text, and
// that the root lockfile agrees with each package.json version.
// Usage: node scripts/check-release-notes.mjs  (exit 1 on any problem)
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function compareSemver(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Lists workspace package directories (relative, POSIX style) from root package.json. */
export function listWorkspaceDirs(rootDir) {
  const root = readJson(join(rootDir, "package.json"));
  const dirs = [];
  for (const pattern of root.workspaces ?? []) {
    if (!pattern.endsWith("/*")) {
      throw new Error(`Unsupported workspace pattern: ${pattern}`);
    }
    const base = join(rootDir, pattern.slice(0, -2));
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base).sort()) {
      if (existsSync(join(base, name, "package.json"))) {
        dirs.push(`${pattern.slice(0, -2)}/${name}`);
      }
    }
  }
  return dirs;
}

/** Returns a list of human-readable problems; an empty list means the check passed. */
export function checkReleaseNotes(rootDir) {
  const problems = [];
  const lockPath = join(rootDir, "package-lock.json");
  const lock = existsSync(lockPath) ? readJson(lockPath) : { packages: {} };

  const dirs = listWorkspaceDirs(rootDir);
  if (dirs.length === 0) problems.push("no workspace packages found");

  for (const dir of dirs) {
    const label = dir;
    const pkg = readJson(join(rootDir, dir, "package.json"));
    const version = pkg.version;
    if (typeof version !== "string" || !SEMVER.test(version)) {
      problems.push(`${label}: package.json version "${version}" is not MAJOR.MINOR.PATCH`);
      continue;
    }

    const lockVersion = lock.packages?.[dir]?.version;
    if (lockVersion !== version) {
      problems.push(
        `${label}: package-lock.json has ${lockVersion ?? "no entry"}, package.json has ${version}`,
      );
    }

    const notesPath = join(rootDir, dir, "release-notes.json");
    if (!existsSync(notesPath)) {
      problems.push(`${label}: missing release-notes.json`);
      continue;
    }
    let notes;
    try {
      notes = readJson(notesPath);
    } catch (err) {
      problems.push(`${label}: release-notes.json is not valid JSON (${err.message})`);
      continue;
    }
    if (!Array.isArray(notes) || notes.length === 0) {
      problems.push(`${label}: release-notes.json must be a non-empty array`);
      continue;
    }

    notes.forEach((entry, i) => {
      const where = `${label}: release-notes.json[${i}]`;
      if (typeof entry?.version !== "string" || !SEMVER.test(entry.version)) {
        problems.push(`${where}: invalid version`);
      }
      if (typeof entry?.date !== "string" || !DATE.test(entry.date)) {
        problems.push(`${where}: date must be YYYY-MM-DD`);
      }
      for (const lang of ["en", "ko"]) {
        if (typeof entry?.[lang] !== "string" || entry[lang].trim() === "") {
          problems.push(`${where}: "${lang}" text is missing or empty`);
        }
      }
      if (
        i > 0 &&
        typeof entry?.version === "string" &&
        typeof notes[i - 1]?.version === "string" &&
        SEMVER.test(entry.version) &&
        SEMVER.test(notes[i - 1].version) &&
        compareSemver(notes[i - 1].version, entry.version) <= 0
      ) {
        problems.push(`${where}: versions must be strictly descending (newest first)`);
      }
    });

    if (notes[0]?.version !== version) {
      problems.push(
        `${label}: newest release-notes entry is ${notes[0]?.version}, package.json has ${version}`,
      );
    }
  }
  return problems;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const problems = checkReleaseNotes(rootDir);
  if (problems.length > 0) {
    for (const p of problems) console.error(`release-notes: ${p}`);
    process.exit(1);
  }
  console.log(
    `release-notes: ok (${listWorkspaceDirs(rootDir)
      .map((d) => relative(rootDir, join(rootDir, d)).replace(/\\/g, "/"))
      .join(", ")})`,
  );
}
