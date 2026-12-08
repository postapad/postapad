# Postapad

A note app for your second brain: write things down, link them together and find them again. Your notes stay on your device, as plain Markdown.

**[Open the web app](https://postapad.isaack.dev)** · **[Download the desktop app](https://github.com/postapad/postapad/releases)** · [한국어](README.ko.md)

Postapad is a place for everything you want to keep and build on: to-do lists, meeting notes, reading notes, ideas that grow into documents. Link notes to each other, lay them out on a board, track what is due, and see how they connect. Notes are plain Markdown (on the desktop, ordinary `.md` files in a folder; in the browser, exportable as a `.zip` at any time), so you can open them in any other editor, put them in your own backups, and still read them years from now without the app. You don't need an account, and nothing leaves your device unless you turn on a feature that needs the network.

Postapad is still early and changes quickly. It is usable every day, but expect rough edges, and keep a backup of notes that matter (see [Your notes stay yours](#your-notes-stay-yours)).

## Getting started

**In the browser.** Open <https://postapad.isaack.dev> in Chrome, Edge, Firefox or Safari. Requirements: a current browser; the oldest supported is Safari 16.4 (iOS and iPadOS 16.4 or later), and equivalent Chrome, Edge and Firefox releases. Older browsers are not supported. Your notes are stored in the browser on the device you use. After the first visit it works offline, and you can install it as an app (on iPhone and iPad: Share > Add to Home Screen). Updates never interrupt you: when a new version is out, an Update button appears, and the app reloads only when you press it.

**On the desktop.** The desktop app is the same Postapad, but your notes are `.md` files in a folder you choose (Postapad calls it your vault), so other programs and sync tools can work with them too. It runs on Windows, macOS (Apple silicon and Intel) and Linux (`.deb`, `.rpm` for Fedora, and AppImage). The builds are not code-signed yet, so your system warns you the first time; [Postapad for desktop](docs/desktop/README.md) walks you through installing, where things are stored, updates and uninstalling.

The interface is in English and Korean. It starts in your system or browser language, and you can change it in Settings.

## What you can do

**Write**

- Edit Markdown in three views: plain **Markdown**, **Formatted** (formatting shown, markup appears where you type) and **Rich text**. Switching views never changes your text.
- Mark lines with labels you define, such as `[todo]` or `[waiting]`, and resolve them by striking them through, so the record stays. Checklists and labels can record when you finished them.
- Add due dates and start dates to a line or a whole note, and see them in a calendar.
- Attach any file, show a text file inside a note and edit it there, and write code with syntax highlighting.
- Korean and other IME input works everywhere, including shortcuts.

**Connect**

- Type `[[` to link to another note. Backlinks show what points to the open note, and a link to a note that doesn't exist yet can create it.
- Embed one note inside another, follow a trail of links back to where you started, and see the headings of a note as an outline.
- A graph shows how your notes connect, and the Links view lists missing notes, notes nothing links to, and notes that share a title.

**Organize**

- Groups, topics, pins, an archive and a trash you can restore from.
- A sticky board (or several) where notes become stickers you can move, resize, group and connect.
- A dashboard with every note in one sortable, filterable table, and bulk actions with Undo.
- Views for labels, checklists, recent changes, attachments and due dates, plus search across everything.
- Turn on revision history to keep earlier versions of a note on this device, compare them and restore one.
- Open a note in its own window; in the desktop app, keep it on top of other windows.

**Extras**

- AI with your own key, and backup to GitHub (both off until you turn them on, described below).
- Link previews (no network requests are made for them), and YouTube or Vimeo players that load only when you click them (off by default).
- Export a note as Beamer slides for LaTeX ([how it works](docs/BEAMER.md)).
- Two styles, Cubical and Classic, in light, dark or your system's theme. And a cat, if you'd like some company (off by default).

## Your notes stay yours

- **Plain files.** Notes are Markdown with a small YAML header. The format is written down in [docs/FORMAT.md](docs/FORMAT.md), so other tools, scripts and language models can read and write it. Postapad keeps your text exactly as you wrote it, byte for byte.
- **No network by default.** No account, no analytics, no fonts or scripts from other sites. Features that need the network (AI, Git backup, video players, update checks in the desktop app) are opt-in and say where they connect. Details in [docs/SECURITY.md](docs/SECURITY.md).
- **Nothing is deleted behind your back.** Deleting moves a note to the trash, and resolving a label strikes it through instead of removing it.
- **Back up browser notes.** In the browser, your notes live in the browser's storage on this device. Browsers can clear a site's storage (Safari does this for sites you haven't used in a while), so use **File > Export all notes (.zip)** from time to time, or use the desktop app, where your notes are files in a folder.

## AI (optional)

AI features are off by default. When you turn them on and add your own provider (Anthropic, an OpenAI-compatible server or a local model such as Ollama or LM Studio), your API key stays on this device, and requests go only to the providers you configure. No AI request is made otherwise.

The AI panel can organize a note, tidy a selection, suggest links or a title, or prepare slides. A suggestion changes nothing until you accept it, and one undo takes it back. In the Chat tab your notes are shared only when you add one to a message or let the model search them. See [docs/SECURITY.md](docs/SECURITY.md#ai-optional).

To let an assistant such as Claude Code or Claude Desktop read your desktop vault, use the read-only MCP server described in [docs/MCP.md](docs/MCP.md).

## Git backup

Postapad can back up your notes to a GitHub repository. It is opt-in: nothing is sent until you connect a repository, and it syncs only when you press **Sync**.

- Use a fine-grained personal access token that can reach one repository only, with Contents set to read and write.
- Use a private repository. A public repository shows a warning bar in the app, because its notes, titles, attachments and history can be read by anyone.
- GitHub can read the repository. The backup is not end-to-end encrypted.
- Files over 50 MB are skipped.

See [docs/GIT-SYNC.md](docs/GIT-SYNC.md) for details.

## Command line tool

`postapad` checks and reads your notes outside the app: `postapad verify` and `postapad stats` work on a desktop vault folder or an exported `.zip`, `postapad share pack|open|verify` makes, inspects and checks share bundles, `postapad ledger verify <folder>` checks a desktop vault's tamper-evident history (exit code 1 when it was changed), and `postapad mcp` runs the read-only MCP server. There are no prebuilt binaries yet; build it with Rust: `cargo build --release -p postapad-cli`.

## Documentation

| Document                                                                                                   | What it covers                                                                |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| [docs/desktop/README.md](docs/desktop/README.md)                                                           | Installing and using the desktop app                                          |
| [docs/FORMAT.md](docs/FORMAT.md)                                                                           | The note file format                                                          |
| [docs/SECURITY.md](docs/SECURITY.md)                                                                       | Network use, Content-Security-Policy, AI                                      |
| [docs/GIT-SYNC.md](docs/GIT-SYNC.md)                                                                       | Git backup design                                                             |
| [docs/MCP.md](docs/MCP.md)                                                                                 | Read-only MCP server                                                          |
| [docs/BEAMER.md](docs/BEAMER.md)                                                                           | Beamer export                                                                 |
| [docs/STORAGE.md](docs/STORAGE.md), [docs/SIDECAR.md](docs/SIDECAR.md), [docs/DESKTOP.md](docs/DESKTOP.md) | Storage contract, desktop storage protocol, desktop security (for developers) |
| [RELEASING.md](RELEASING.md)                                                                               | How releases are made                                                         |

## Self-hosting a relay

The relay is a small program that introduces two devices so they can share notes. It never sees note content. Every address and limit is configuration; nothing is built in.

```sh
docker build -f docker/relay.Dockerfile -t postapad-relay .
docker run -d --name postapad-relay -p 127.0.0.1:8787:8787 \
  -v "$PWD/docker/relay.example.toml:/config/relay.toml:ro" \
  postapad-relay --config /config/relay.toml
```

Put a reverse proxy with TLS (for example Caddy) in front and give the app the `wss://` address. Without Docker: `cargo run --release -p postapad-relay-native -- --config docker/relay.example.toml`. Settings come from the file, then `POSTAPAD_RELAY_*` environment variables, then flags (`--help` lists them). Behind a proxy, set `client_ip_header` so per-address limits see real clients. To require a token, put the SHA-256 of each allowed token in `auth.token_sha256` and set `auth.mode = "token"`.

## Development

The web app (`apps/web`, TypeScript, Preact and CodeMirror 6) is the whole app. The desktop app (`apps/electron`) wraps the same build and keeps notes in a folder through a Rust process (`crates/`). Shared, platform-free logic lives in `packages/core`.

```
npm install
npm run typecheck
npm test
npm run build
```

`npm run dev -w apps/web` starts the web app locally. `npm run test:e2e` runs the Playwright tests against the production build, and `npm run rust:check` runs the Rust checks. [AGENTS.md](AGENTS.md) lists every check and the project's rules.

## Deployment

Pushes to `main` deploy the tested web build to <https://postapad.isaack.dev> through GitHub Pages once the required web checks (`pwa-critical-ok`) pass and `main` has not moved on. Non-blocking checks (`non-critical-ok`, such as formatting and the desktop/Rust jobs) report separately; see `.github/workflows/ci.yml`. One-time setup: in the repository settings, set Pages > Source to "GitHub Actions", and add a DNS `CNAME` record for `postapad.isaack.dev` pointing to `postapad.github.io`. The `CNAME` file is shipped from `apps/web/public/`.

## License

MIT, see [LICENSE](LICENSE).
