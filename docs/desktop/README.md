# Postapad for Windows

The desktop app is the same Postapad you get in the browser, but your notes are ordinary Markdown (`.md`) files in a
folder you choose. Nothing is sent anywhere; the app makes no network requests unless you turn on an optional feature.

Early builds are **not code-signed**. Windows therefore shows a warning the first time you run the installer (see
below). The installer is per-user: it needs no administrator rights.

## Install

1. Open the [Releases page](https://github.com/postapad/postapad/releases) and download `Postapad-Setup-<version>.exe`
   from the newest release.
2. Run it. Windows SmartScreen may say "Windows protected your PC" because the file is unsigned. Choose
   **More info**, then **Run anyway**.
3. Finish the wizard. Postapad installs for your user account only (no administrator rights needed, and the install
   folder is fixed) and appears in the Start menu.

If you would rather not run an unsigned installer, use the web app at <https://postapad.isaack.dev> instead; it works
in the same way, with notes stored in the browser.

## Your vault folder

On first start Postapad asks where your notes live. You can:

- **Choose a folder** (any folder you like, for example one inside OneDrive or a synced folder), or
- **Use Documents\Postapad**, which Postapad creates for you.

Each note is one `.md` file; sub-folders are note groups. You can edit the files with any other program: the changes
show up in Postapad, and Postapad never overwrites a change it did not expect. Files that are not `.md` are left
alone.

Folders that are unsafe to use as a vault (a whole drive, your home folder itself, Windows or Program Files folders)
are refused. File menu > **Open vault folder…** and **Switch vault** change the vault; **Reveal in Explorer** shows
the open note's file (also in a note's right-click menu); **Check vault…** reads every note file and lists anything that looks wrong (it never changes
your files).

## What is stored where

| What | Where |
| --- | --- |
| Notes | Your vault folder, one `.md` file each |
| Attachments | `attachments\` inside the vault folder |
| Trash, note history, labels, vault identity | `.postapad\` inside the vault folder (move the whole folder and they come with it) |
| Settings, the list of recent vaults, window position, log files | `%APPDATA%\Postapad` (on this computer only) |

The log file (`%APPDATA%\Postapad\logs\main.log`) contains no note text, titles, file names or folder paths.

## Windows

- **Window > Open note in new window** opens the note in its own window. A note can be open in one window at a time;
  other windows show it as busy until it is closed.
- **Keep on top** (Window menu, and a button in each note window) keeps that window above all others, handy for a
  checklist next to other work.
- The menu bar is the title bar; drag it to move the window. Window size and position are remembered.

## Open with

Right-click a `.md` file in Explorer, choose **Open with** and pick Postapad (Windows asks once whether to make it
the default). A file inside your vault opens that note. A file from anywhere else is offered as a new note in your
vault; the original file is never changed.

## Updates

Updates are installers. When a new version is out, download the new `Postapad-Setup-<version>.exe` from the Releases
page and run it; it replaces the old version and keeps your notes and settings. The app only looks for updates when you
ask it to (Help menu) or when you turn that on in Settings.

## Uninstall

Uninstall Postapad from Windows **Settings > Apps**. This removes the program only: your vault folder and
`%APPDATA%\Postapad` are kept, so installing again picks up where you left off. Delete those folders yourself if you
want everything gone.
