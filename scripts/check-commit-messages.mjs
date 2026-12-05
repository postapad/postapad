#!/usr/bin/env node
// Rejects commit messages that contain private planning identifiers (see scripts/lib/planning-ids.mjs).
//
//   node scripts/check-commit-messages.mjs --file <path>     git commit-msg hook (scripts/hooks/commit-msg)
//   node scripts/check-commit-messages.mjs --ci              CI: the commits a push or pull request adds
//   node scripts/check-commit-messages.mjs --range a..b      any revision range
//
// Commits dated before ENFORCED_SINCE are skipped: they predate the rule and are never rewritten.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { findPlanningId } from "./lib/planning-ids.mjs";

export const ENFORCED_SINCE = "2026-12-06";
const ZERO = /^0+$/;

function git(args) {
  return execFileSync("git", args, { encoding: "utf8" });
}

function resolves(rev) {
  try {
    git(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/** The revision range a CI run has to check. Falls back to the head commit when nothing better is known. */
export function ciRange(env = process.env) {
  if (resolves("HEAD^2") && resolves("HEAD^1")) return "HEAD^1..HEAD^2"; // pull request merge commit
  const before = env.BEFORE_SHA ?? "";
  if (before && !ZERO.test(before) && resolves(before)) return `${before}..HEAD`;
  return "HEAD^..HEAD";
}

function messagesIn(range) {
  const raw = git([
    "log",
    "--no-merges",
    `--since=${ENFORCED_SINCE}`,
    "--format=%H%x00%B%x01",
    range,
  ]);
  return raw
    .split("\x01")
    .map((entry) => entry.replace(/^\n+/, ""))
    .filter(Boolean)
    .map((entry) => {
      const [sha, message] = entry.split("\0");
      return { sha, message };
    });
}

function fail(lines) {
  console.error("Commit message check FAILED:");
  for (const line of lines) console.error(`  ${line}`);
  console.error(
    "Describe the change in plain words; planning identifiers and the private planning repository stay out of commit messages.",
  );
  process.exitCode = 1;
}

function main(argv) {
  const [mode, value] = argv;
  if (mode === "--file") {
    const hit = findPlanningId(readFileSync(value, "utf8"));
    if (hit) fail([`"${hit.id}" in: ${hit.line}`]);
    return;
  }
  const range = mode === "--ci" ? ciRange() : mode === "--range" ? value : null;
  if (range === null) {
    console.error("Usage: check-commit-messages.mjs --file <path> | --ci | --range <a..b>");
    process.exitCode = 2;
    return;
  }
  const bad = [];
  for (const { sha, message } of messagesIn(range)) {
    const hit = findPlanningId(message);
    if (hit) bad.push(`${sha.slice(0, 12)}: "${hit.id}" in: ${hit.line}`);
  }
  if (bad.length > 0) fail(bad);
  else console.log(`Commit message check passed (${range}).`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(process.argv.slice(2));
