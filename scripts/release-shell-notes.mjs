// Builds the GitHub Release body for a desktop shell release from the newest entry of
// apps/electron/release-notes.json: English, then Korean, each with the unsigned-installer hint.
// Usage: node scripts/release-shell-notes.mjs <version> [notes.json]   (prints Markdown to stdout)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DEFAULT_NOTES = new URL("../apps/electron/release-notes.json", import.meta.url);

/** Markdown body for `version`; throws when the newest entry is for another version. */
export function buildNotes(entries, version) {
  const e = entries[0];
  if (!e || e.version !== version) {
    throw new Error(`newest release note is ${e?.version ?? "missing"}, expected ${version}`);
  }
  return [
    `## Postapad ${version} for Windows`,
    "",
    e.en,
    "",
    "The installer is not code-signed. If Windows SmartScreen warns about it, choose **More info > Run anyway**. Compare the file with `SHA256SUMS.txt` if you want to check the download.",
    "",
    "---",
    "",
    `## Windows용 Postapad ${version}`,
    "",
    e.ko,
    "",
    "설치 파일에는 코드 서명이 없습니다. Windows SmartScreen 경고가 뜨면 **추가 정보 > 실행**을 선택하세요. 다운로드를 확인하려면 `SHA256SUMS.txt`와 비교하세요.",
    "",
  ].join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [version, file] = process.argv.slice(2);
  if (!version) {
    console.error("usage: node scripts/release-shell-notes.mjs <version> [notes.json]");
    process.exit(2);
  }
  const entries = JSON.parse(readFileSync(file ?? DEFAULT_NOTES, "utf8"));
  process.stdout.write(buildNotes(entries, version));
}
