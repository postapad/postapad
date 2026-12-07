# Postapad for desktop

The desktop app is the same Postapad you get in the browser, but your notes are ordinary Markdown (`.md`) files in a
folder you choose. It runs on Windows, macOS (Apple silicon and Intel) and Linux. Nothing is sent anywhere; the app
makes no network requests unless you turn on an optional feature.

Early builds are **not code-signed**, so your system warns the first time you open them (see below). If you would
rather not run an unsigned app, use the web app at <https://postapad.isaack.dev> instead; it works in the same way,
with notes stored in the browser.

## Install

Open the [Releases page](https://github.com/postapad/postapad/releases) and download the file for your computer from
the newest release.

### Windows

1. Download `Postapad-Setup-<version>.exe` and run it. Windows SmartScreen may say "Windows protected your PC"
   because the file is unsigned. Choose **More info**, then **Run anyway**.
2. Finish the wizard. Postapad installs for your user account only (no administrator rights needed, and the install
   folder is fixed) and appears in the Start menu.

### macOS

1. Download `Postapad-<version>-mac-arm64.dmg` for a Mac with Apple silicon (M1 or later), or
   `Postapad-<version>-mac-x64.dmg` for a Mac with an Intel processor. (Apple menu > **About This Mac** shows which one you
   have.)
2. Open the `.dmg` and drag Postapad into **Applications**.
3. Open Postapad. macOS says it cannot check the app for malicious software, because it is unsigned. Open
   **System Settings > Privacy & Security**, scroll down to the message about Postapad and click **Open Anyway**.
   You only need to do this once.

### Linux (x64)

- **Debian, Ubuntu and relatives**: download `Postapad-<version>-linux-amd64.deb` and install it with your software
  center or `sudo apt install ./Postapad-<version>-linux-amd64.deb`. Postapad appears in the app menu.
- **Fedora, RHEL and relatives**: download `Postapad-<version>-linux-x86_64.rpm` and install it with
  `sudo dnf install ./Postapad-<version>-linux-x86_64.rpm`.
- **Other distributions**: download `Postapad-<version>-linux-x86_64.AppImage`, make it executable
  (`chmod +x Postapad-*.AppImage`) and run it. On Ubuntu 24.04 and later the AppImage may not start because of
  AppArmor's sandbox rules; use the `.deb` there.

## Your vault folder

On first start Postapad asks where your notes live. You can:

- **Choose a folder** (any folder you like, for example one inside OneDrive or a synced folder), or
- **Use Documents/Postapad** (`Documents\Postapad` on Windows), which Postapad creates for you.

Each note is one `.md` file; sub-folders are note groups. You can edit the files with any other program: the changes
show up in Postapad, and Postapad never overwrites a change it did not expect. Files that are not `.md` are left
alone.

Folders that are unsafe to use as a vault (a whole drive, your home folder itself, system or program folders) are
refused. File menu > **Open vault folder…** and **Switch vault** change the vault; **Reveal in Explorer** (**Reveal in
file manager** on macOS and Linux) shows the open note's file (also in a note's right-click menu); **Check vault…** reads every note file and lists anything that looks wrong (it never changes
your files).

## What is stored where

| What | Where |
| --- | --- |
| Notes | Your vault folder, one `.md` file each |
| Attachments | `attachments\` inside the vault folder |
| Trash, note history, labels, vault identity | `.postapad\` inside the vault folder (move the whole folder and they come with it) |
| Settings, the list of recent vaults, window position, log files | The app data folder, on this computer only: `%APPDATA%\Postapad` (Windows), `~/Library/Application Support/Postapad` (macOS), `~/.config/Postapad` (Linux) |

The log file (`logs/main.log` in the app data folder) contains no note text, titles, file names or folder paths.

## Windows

- **Window > Open note in new window** opens the note in its own window. A note can be open in one window at a time;
  other windows show it as busy until it is closed.
- **Keep on top** (Window menu, and a button in each note window) keeps that window above all others, handy for a
  checklist next to other work.
- On Windows the menu bar is the title bar; drag it to move the window. Window size and position are remembered.

## Open with

On Windows, right-click a `.md` file in Explorer, choose **Open with** and pick Postapad (Windows asks once whether to
make it the default). On Linux, the `.deb`, `.rpm` and AppImage register Postapad for Markdown files, so it shows up under
**Open With** in your file manager. Opening files from Finder is not supported on macOS yet. A file inside your vault opens that note. A file from anywhere else is offered as a new note in your
vault; the original file is never changed.

## Updates

The installer updates the app itself. When a new version is out, download the new installer for your computer from the
Releases page and install it the same way (on macOS, replace the app in Applications; on Linux, install the new
`.deb` or `.rpm`, or swap the AppImage file); it keeps your notes and settings. The app only looks for updates when you
ask it to (Help menu) or when you turn that on in Settings.

## App content updates

Besides the installer, Postapad can update the app content (the part you see and use) without a new installer. This also happens only when you ask: **Help > Check for updates**, or at start if you turned on "Check for updates on start" in Settings. A check contacts GitHub (for a new installer) and `postapad.isaack.dev` (for new app content); nothing else is ever contacted.

If new app content is available, the update window shows its size and release notes in an **App content** section. Nothing downloads until you press **Download**. Postapad only accepts content that is signed by the Postapad project and checks every file; otherwise nothing is installed. When the download is done, press **Reload**: Postapad saves your notes in all windows, then reloads. Your notes and settings are not touched.

If the new content does not start, Postapad goes back to the previous version by itself and tells you once. If the new content needs a newer desktop app, the window says so; install the new installer first.

### 앱 콘텐츠 업데이트

설치 파일을 새로 받지 않고도 앱 콘텐츠(화면과 기능)를 업데이트할 수 있습니다. 이 확인도 직접 요청할 때만 실행됩니다. **도움말 > 업데이트 확인**을 누르거나, 설정에서 "시작할 때 업데이트 확인"을 켠 경우에만 시작할 때 확인합니다. 확인할 때는 GitHub(새 설치 파일)와 `postapad.isaack.dev`(새 앱 콘텐츠) 두 곳에만 접속하며, 그 밖의 곳에는 접속하지 않습니다.

새 앱 콘텐츠가 있으면 업데이트 창의 **앱 콘텐츠** 영역에 크기와 변경 내용이 표시됩니다. **다운로드**를 누르기 전에는 아무것도 내려받지 않습니다. Postapad 프로젝트가 서명한 콘텐츠만 받아들이며 모든 파일을 검증합니다. 검증에 실패하면 아무것도 설치되지 않습니다. 다운로드가 끝나면 **다시 불러오기**를 누르세요. 모든 창의 노트를 먼저 저장한 뒤 다시 불러옵니다. 노트와 설정은 바뀌지 않습니다.

새 콘텐츠가 시작되지 않으면 Postapad가 스스로 이전 버전으로 되돌리고 한 번 알려 줍니다. 새 콘텐츠를 쓰려면 더 새로운 데스크톱 앱이 필요하다는 안내가 나오면 먼저 새 설치 파일을 설치하세요.

## Uninstall

- **Windows**: uninstall Postapad from **Settings > Apps**.
- **macOS**: move Postapad from Applications to the Trash.
- **Linux**: `sudo apt remove postapad` for the `.deb`, `sudo dnf remove postapad` for the `.rpm`, or delete the AppImage file.

This removes the program only: your vault folder and the app data folder (see [What is stored where](#what-is-stored-where))
are kept, so installing again picks up where you left off. Delete those folders yourself if you want everything gone.
