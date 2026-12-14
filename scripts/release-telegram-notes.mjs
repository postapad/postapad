// Builds the GitHub Release body for a Telegram bot host release from the newest entry of
// crates/postapad-telegram/release-notes.json: English, then Korean, each with the container image and the guide.
// Usage: node scripts/release-telegram-notes.mjs <version> [notes.json]   (prints Markdown to stdout)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DEFAULT_NOTES = new URL("../crates/postapad-telegram/release-notes.json", import.meta.url);
const IMAGE = "ghcr.io/postapad/postapad-telegram";
const GUIDE = "https://github.com/postapad/postapad-telegram";

/** Markdown body for `version`; throws when the newest entry is for another version. */
export function buildNotes(entries, version) {
  const e = entries[0];
  if (!e || e.version !== version) {
    throw new Error(`newest release note is ${e?.version ?? "missing"}, expected ${version}`);
  }
  return [
    `## Postapad Telegram bot host ${version}`,
    "",
    e.en,
    "",
    `Container image: \`${IMAGE}:${version}\`. Setup guide: ${GUIDE}`,
    "",
    "To check the Linux binary, compare it against `SHA256SUMS.txt`.",
    "",
    "---",
    "",
    `## Postapad 텔레그램 봇 호스트 ${version}`,
    "",
    e.ko,
    "",
    `컨테이너 이미지: \`${IMAGE}:${version}\`. 설정 안내: ${GUIDE}`,
    "",
    "Linux 실행 파일이 맞는지 확인하려면 `SHA256SUMS.txt`와 비교해 보세요.",
    "",
  ].join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [version, file] = process.argv.slice(2);
  if (!version) {
    console.error("usage: node scripts/release-telegram-notes.mjs <version> [notes.json]");
    process.exit(2);
  }
  const entries = JSON.parse(readFileSync(file ?? DEFAULT_NOTES, "utf8"));
  process.stdout.write(buildNotes(entries, version));
}
