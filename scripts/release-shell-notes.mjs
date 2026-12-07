// Builds the GitHub Release body for a desktop shell release from the newest entry of
// apps/electron/release-notes.json: English, then Korean. Each language has the note itself, which file to
// download, and one "before you install" part for the unsigned installers on every platform.
// Usage: node scripts/release-shell-notes.mjs <version> [notes.json]   (prints Markdown to stdout)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DEFAULT_NOTES = new URL("../apps/electron/release-notes.json", import.meta.url);

/** Installer file names for `version`, as electron-builder writes them (apps/electron/electron-builder.yml). */
export function assetNames(version) {
  return {
    win: `Postapad-Setup-${version}.exe`,
    macArm: `Postapad-${version}-mac-arm64.dmg`,
    macIntel: `Postapad-${version}-mac-x64.dmg`,
    deb: `Postapad-${version}-linux-amd64.deb`,
    rpm: `Postapad-${version}-linux-x86_64.rpm`,
    appImage: `Postapad-${version}-linux-x86_64.AppImage`,
  };
}

/** Markdown body for `version`; throws when the newest entry is for another version. */
export function buildNotes(entries, version) {
  const e = entries[0];
  if (!e || e.version !== version) {
    throw new Error(`newest release note is ${e?.version ?? "missing"}, expected ${version}`);
  }
  const a = assetNames(version);
  return [
    `## Postapad ${version}`,
    "",
    e.en,
    "",
    "**Which file to download**",
    "",
    `- Windows: \`${a.win}\``,
    `- Mac with Apple silicon (M1 or later): \`${a.macArm}\``,
    `- Mac with an Intel processor: \`${a.macIntel}\``,
    `- Linux: \`${a.deb}\` for Ubuntu, Debian and their relatives, \`${a.rpm}\` for Fedora and its relatives, or \`${a.appImage}\` for other distributions`,
    "",
    "**Before you install**",
    "",
    "The installers aren't code-signed yet, so your computer will probably ask whether you trust them.",
    "",
    "- **Windows**: SmartScreen may warn you. Click **More info**, then **Run anyway**.",
    "- **Mac**: drag Postapad into Applications and open it. When macOS says it can't check the app, open **System Settings > Privacy & Security**, scroll down and click **Open Anyway**. You only need to do this once.",
    "- **Linux**: install the `.deb` with your software center or `sudo apt install ./" +
      a.deb +
      "`. On Fedora, install the `.rpm` with `sudo dnf install ./" +
      a.rpm +
      "`. For the AppImage, mark it as executable (`chmod +x`) and run it. On Ubuntu 24.04 and later the AppImage may refuse to start because of the system's sandbox rules; the `.deb` works there.",
    "",
    "If you'd like to check a download, compare it against `SHA256SUMS.txt`.",
    "",
    "---",
    "",
    `## Postapad ${version}`,
    "",
    e.ko,
    "",
    "**어떤 파일을 받으면 되나요**",
    "",
    `- Windows: \`${a.win}\``,
    `- Apple 실리콘(M1 이후) Mac: \`${a.macArm}\``,
    `- Intel 프로세서 Mac: \`${a.macIntel}\``,
    `- Linux: Ubuntu, Debian 계열은 \`${a.deb}\`, Fedora 계열은 \`${a.rpm}\`, 그 밖의 배포판은 \`${a.appImage}\``,
    "",
    "**설치 전에**",
    "",
    "아직 설치 파일에 코드 서명이 없어서, 컴퓨터가 믿어도 되는 파일인지 물어볼 거예요.",
    "",
    "- **Windows**: SmartScreen 경고가 뜨면 **추가 정보**를 누른 뒤 **실행**을 선택하세요.",
    "- **Mac**: Postapad를 응용 프로그램 폴더로 끌어 놓고 실행하세요. macOS가 앱을 확인할 수 없다고 하면 **시스템 설정 > 개인정보 보호 및 보안**에서 아래로 내려 **그래도 열기**를 누르세요. 처음 한 번만 하면 돼요.",
    "- **Linux**: `.deb`는 소프트웨어 센터나 `sudo apt install ./" +
      a.deb +
      "`로 설치하세요. Fedora에서는 `.rpm`을 `sudo dnf install ./" +
      a.rpm +
      "`로 설치하면 돼요. AppImage는 실행 권한을 준 뒤(`chmod +x`) 실행하면 돼요. Ubuntu 24.04 이후에서는 시스템의 샌드박스 규칙 때문에 AppImage가 시작되지 않을 수 있는데, 그럴 땐 `.deb`를 쓰세요.",
    "",
    "내려받은 파일이 맞는지 확인하고 싶다면 `SHA256SUMS.txt`와 비교해 보세요.",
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
