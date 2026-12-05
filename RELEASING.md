# Releasing

Last updated: 2026-12-05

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
- Electron shell tag (when the shell exists): `v<version>`, without a prefix.
  Only this tag creates a GitHub Release.
- Package tags: `<name>-v<version>`.

## Build rule

The version, commit, and build time must not appear inside bundled JavaScript
(build-stamp rule). They go in `index.html` meta tags and the release manifest only.
