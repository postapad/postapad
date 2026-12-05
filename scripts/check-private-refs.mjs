#!/usr/bin/env node
// Public-repo hygiene (project hygiene rule): tracked files must not reference private planning IDs
// or the private planning repository. Scans `git ls-files` content and exits 1 on any hit.
// Binary files and the Markdown content of fixtures/** are skipped (fixtures are byte-exact data).
// Run from the repo root: `npm run privacy:check`.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

// Written so that this file does not contain its own matches.
const PATTERN = new RegExp(
  [
    "D-0[0-9]{2}",
    "\\bI-[0-9]{1,2}\\b",
    "Q-0[0-9]{2}",
    "\\bT[0-9]-[0-9]{2}\\b",
    "AC-[0-9]",
    "internal\\-docs",
    "brain[s]torm",
  ].join("|"),
  "",
);

function trackedFiles() {
  const out = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" });
  return out.split("\0").filter(Boolean);
}

function isSkipped(path) {
  return path.startsWith("fixtures/") && path.endsWith(".md");
}

function main() {
  const hits = [];
  for (const path of trackedFiles()) {
    if (isSkipped(path)) continue;
    const buffer = readFileSync(path);
    if (buffer.includes(0)) continue; // binary
    const lines = buffer.toString("utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      const match = PATTERN.exec(line);
      if (match) hits.push(`${path}:${index + 1}: ${match[0]}`);
    });
  }

  if (hits.length > 0) {
    console.error(`Private reference check FAILED: ${hits.length} hit(s):`);
    for (const hit of hits) console.error(`  ${hit}`);
    console.error(
      "Replace private planning IDs with the reason in plain words (project hygiene rule).",
    );
    process.exitCode = 1;
  } else {
    console.log("Private reference check passed: no private planning IDs in tracked files.");
  }
}

main();
