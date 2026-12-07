# Postapad — agent rules

Markdown note editor, local-first PWA (MIT). npm workspaces monorepo.

## Layout

- `packages/core` — pure TypeScript logic (parse/serialize, formats). No DOM, Node, or Electron imports.
- `apps/web` — Preact web app. Never imports `electron`; desktop features go through `PlatformBridge`.
- `fixtures/` — the only test data. Tests must not depend on anything else.

## Commands (repo root)

- `npm run typecheck`, `npm test`, `npm run build`. Run all three before committing.
- Style and policy: `npm run lint`, `npm run format` (write) / `npm run format:check`, `npm run licenses:check`, `npm run check:release-notes` (npm workspaces and Rust crates), `npm run privacy:check`, `npm run contrast:check` (builds the web app first).
- `npm run test:e2e` runs Playwright against the production build.
- `npm run i18n:check` is local-only (not a CI gate); run it after changing UI strings.
- `npm run rust:check` runs the Rust checks (see below).
- CI (`.github/workflows/ci.yml` orchestrator + reusable `_*.yml`) runs all of the above except `i18n:check`; a `changes` job maps changed files to jobs through `ci/components.json` (fails open to a full run) and checks split into two aggregates: `pwa-critical-ok` (what the web app ships: core/web/sidecar-client lint, typecheck and unit tests, licenses, release notes, privacy, corpus, web e2e, smoke, contrast) gates the Pages deploy; `non-critical-ok` (format, commit messages, Electron lint/typecheck/tests, Rust, TS/Rust diff fuzz) fails the run but never blocks the deploy. Web is built once (`web-dist`); smoke, contrast and the Pages deploy use those exact bytes. Third-party actions are pinned to full commit SHAs; `scripts/ci-workflow.test.ts` lints the workflows.

## Lint gates

- `npm run lint` runs typescript-eslint `strictTypeChecked` + `stylisticTypeChecked` on `packages/core` and `apps/web`. A targeted `eslint-disable` needs a one-line reason; no blanket disables.
- Banned outside `apps/web/src/net/` (and the service worker): `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `navigator.sendBeacon`.
- Banned everywhere in app code: `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, `new Function`, string timers.
- Module boundaries: `packages/core` imports no DOM, Node, Electron or app code (its tsconfig has no DOM lib); `apps/web` never imports `electron`.
- `apps/web/test/csp-allowlist.test.ts` pins the CSP to an explicit allowlist: widening the policy means editing the test with a reason.
- Commit messages must not contain private planning identifiers. Enable the local hook once per clone: `git config core.hooksPath scripts/hooks`. CI runs the same check on the commits a push or pull request adds (`npm run commits:check`).

## Rust

Cargo workspace in `crates/` (`postapad-core`, `postapad-cli` builds the `postapad` binary). Toolchain is pinned in `rust-toolchain.toml`.

- Checks: `npm run rust:check` (fmt, clippy `-D warnings`, test, all `--locked`), plus `cargo deny check` (license/advisory/source gate, `deny.toml`).
- Every crate has `#![forbid(unsafe_code)]`; workspace lints enforce it (`unsafe_code = "forbid"`; clippy `pedantic` as warnings, justified allows listed in the root `Cargo.toml`). Libraries use `thiserror`, binaries `anyhow`; never log note content or secrets.
- Rust logic that mirrors TypeScript (format, parsers) must pass the same `fixtures/` corpus; change both in one PR.
- Dependencies: permissive licenses only (allowlist in `deny.toml`); report name, version, license, crate, reason. Crates are `publish = false`.
- Each worktree has its own `target/`; do not share `CARGO_TARGET_DIR` between parallel agents.

## Code boundaries

- `packages/core` must stay free of DOM/Node/Electron APIs.
- No version, commit, or build time inside bundled JS (breaks hash-stable chunks); these belong in `index.html` meta and the release manifest only.
- Relay/server URLs are configuration, never hard-coded.

## Data safety

- Plain and semi-WYSIWYG editing is byte-exact: `serialize(parse(f)) === f`. Keep round-trip tests (Korean text, `---` in body, unclosed fences, CRLF) green.
- Never delete user data implicitly; delete goes to trash. Preserve unknown frontmatter keys.
- Note identity is the frontmatter `id`, not filename or title.
- Exported files are UI-language independent: no `t()` in serialization.
- Resolving a label is strikethrough, never removal.

## Security and privacy

- Shortcuts and editor decorations must be IME-safe (Korean composition never dropped or duplicated).
- No `innerHTML` with user or imported content. Never execute imported files. Links in notes never navigate the app window.
- No external network requests by default (no CDN, external fonts, analytics). Any exception is opt-in and listed in the CSP with a reason.
- Secrets (API keys, private keys) never in logs, exports, or URLs.
- Origin-shared store names use the `postapad` prefix; never use un-prefixed `caches.match()`.

## Private samples

`samples/` (any folder) is private and git-ignored. Never open, copy, or quote it into code, fixtures, logs, commits, or CI output.

## Dependencies

Prefer a small local utility over a new package. Every new runtime dependency must have a permissive, MIT-compatible license; copyleft needs explicit maintainer approval. Report each addition: name, version, license, workspace, reason.

## Versioning

Versions are bumped only when a change lands on `main`, never earlier on a branch. On a branch, put the en + ko release note in `apps/<web|electron>/release-notes.pending/<branch>.json` (`{"kind": "feature" | "fix", "en": "...", "ko": "..."}`) and leave `package.json` and `release-notes.json` versions alone.

To land, one session at a time: tell the other running sessions `LANDING <component>` (wait if another one is landing), rebase on the latest `origin/main`, bump from main's current version (feature = minor, fix = patch), move the pending note into `release-notes.json` under that version and delete the pending file, run the full check suite, push it as one commit, then tell the others `LANDED <component> <version> <sha>`. If the branch already bumped a version, drop that bump on rebase and do it again this way.

Merge shared JSON (release notes, i18n) as "HEAD version + my keys", never overwrite. Do not create release tags.

## Git and parallel work

- Use your own git worktree and a disjoint set of files.
- Stage only your own files by path. Never `git add -A` or `git add .`.
- Small, focused commits; English messages.
- Never force-push or rewrite pushed history. Push only when checks pass.
- Windows: a worktree's `node_modules` entries are usually junctions into the main checkout. Remove a worktree only with `node scripts/worktree-remove.mjs <path> [--force]`: it removes every link first (the link, not its target), checks none is left, then runs `git worktree remove`. Never run `git worktree remove --force`, PowerShell `Remove-Item -Recurse` or another recursive delete on a worktree that still has junctions; they can follow a junction and delete the main tree's files.
- Playwright: use a dedicated port per worktree; a reused preview server may belong to another agent.
