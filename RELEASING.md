# Releasing

Last updated: 2026-12-06

Postapad has independent version numbers per component. Today those are
`apps/web` (the web app) and `packages/core` (the shared core library).
Each component's current version is the `version` field in its `package.json`.

## Bump rule

- A commit that changes what users get (behaviour, UI, data format, or
  anything they can see or rely on) bumps the version of every component it
  touches, **in the same commit**, and adds a note to that component's
  `release-notes.json`, with both `en` and `ko` text.
- Tests-only, docs-only, CI-only, and pure refactors with identical behaviour
  do not bump.
- While the major version is 0, a new feature bumps the minor version
  (`0.1.0` to `0.2.0`) and a fix or small tweak bumps the patch version
  (`0.1.0` to `0.1.1`). Move to 1.0.0 only when the maintainer decides.
- Before bumping, re-read the current version from the file. Other sessions may
  have bumped it. Never reuse or lower a version that is already on `main`.
- Keep the three places in agreement in the same commit: the `version` in
  `package.json`, the workspace entry `version` in `package-lock.json` (run
  `npm install --package-lock-only`), and the new top entry in
  `release-notes.json`.
- Release notes are written for users, not developers. One entry per version,
  one to three sentences in each language. Mention anything that affects data,
  such as a migration or a changed address.
- If `release-notes.json` changed upstream, keep both sides: the entries stay in
  strictly descending version order.

Each entry has this shape (newest first):

```json
{ "version": "0.2.0", "date": "2026-12-05", "en": "...", "ko": "..." }
```

## Check

```
npm run check:release-notes
```

This checks that every workspace package has a `release-notes.json` whose newest
entry equals its `package.json` version, that `en` and `ko` are non-empty, that
the lockfile agrees, and that versions are strictly descending. `npm test` runs
the same rules as a vitest suite (`scripts/check-release-notes.test.ts`).

## Tags and releases

- Tags are created only by the maintainer, after the user has approved the
  release (project rule). Agents never create or push release tags or GitHub
  Releases on their own.
- Web app tag: `web-v<version>`, which must equal `apps/web/package.json`.
- Electron shell tag: `v<version>`, without a prefix, equal to
  `apps/electron/package.json`. Only this tag creates a GitHub Release (see below).
- Package tags: `<name>-v<version>`.

## Desktop release (Windows installer)

1. Bump `apps/electron/package.json` (and the lockfile entry) and add the user-facing
   entry to `apps/electron/release-notes.json`; `npm run check:release-notes` must pass.
2. Land the change on `main` and wait until CI is green on that commit.
3. The maintainer tags that commit `v<version>` and pushes the tag.
4. The `Release shell` workflow checks that the tag equals the shell version and that the
   tagged commit is on `main`, runs the desktop checks (unit tests, Electron e2e), builds
   the unsigned installer, waits for approval of the `shell-release` environment, and
   creates a **draft** GitHub Release with `Postapad-Setup-<version>.exe`,
   `SHA256SUMS.txt` and English and Korean notes (including the SmartScreen hint).
5. The maintainer downloads the installer from the draft, checks it, and publishes the
   Release by hand. The in-app update check ignores drafts.

Dry run: start `Release shell` from the Actions tab (workflow_dispatch). It builds and
tests everything and keeps the installer as a workflow artifact (14 days), but creates
no Release.

One-time setup by the maintainer: in the repository settings create the environment
`shell-release` with the maintainer as a required reviewer (limit it to `v*` tags).

## Build rule

The version, commit, and build time must not appear inside bundled JavaScript
(build-stamp rule). They go in `index.html` meta tags and the release manifest only.
