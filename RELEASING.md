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

## Desktop release (Windows, macOS, Linux installers)

1. Bump `apps/electron/package.json` (and the lockfile entry) and add the user-facing
   entry to `apps/electron/release-notes.json`; `npm run check:release-notes` must pass.
2. Land the change on `main` and wait until CI is green on that commit.
3. The maintainer tags that commit `v<version>` and pushes the tag.
4. The `Release shell` workflow checks that the tag equals the shell version and that the
   tagged commit is on `main`, then runs the desktop checks (Rust and shell unit tests,
   Electron e2e) and builds the unsigned installers on each platform:
   - Windows (`windows-latest`): `Postapad-Setup-<version>.exe` (NSIS, x64)
   - macOS Apple silicon (`macos-latest`): `Postapad-<version>-mac-arm64.dmg`
   - macOS Intel (`macos-15-intel`): `Postapad-<version>-mac-x64.dmg`
   - Linux (`ubuntu-22.04`): `Postapad-<version>-linux-amd64.deb`,
     `Postapad-<version>-linux-x86_64.rpm` and `Postapad-<version>-linux-x86_64.AppImage`; built on the oldest supported Ubuntu
     image so the bundled `postapad` binary needs no newer glibc than 2.35.

   It then waits for approval of the `shell-release` environment and creates a **draft**
   GitHub Release with all six installers, `SHA256SUMS.txt` and English and Korean notes
   (which file to download, and how to open an unsigned installer on each platform).

5. The maintainer downloads the installers from the draft, checks them, and publishes the
   Release by hand. The in-app update check ignores drafts.

The in-app update check falls back to the `releases.atom` feed when the GitHub API rate-limits,
and that fallback only accepts entries whose Release title is exactly `Postapad <version>`, so
never rename a desktop Release. A mac-x64 unit test once timed out on the Intel runner: rerun
only the failed job (`gh run rerun <id> --failed`) before suspecting the code.

None of the installers is code-signed. The macOS app is signed ad hoc (`identity: "-"`),
which Apple silicon needs to run it at all; Gatekeeper still asks on first open.

Dry run: start `Release shell` from the Actions tab (workflow_dispatch). It builds and
tests everything and keeps the installers as workflow artifacts (14 days), but creates
no Release.

One-time setup by the maintainer: in the repository settings create the environment
`shell-release` with the maintainer as a required reviewer (limit it to `v*` tags).
A `v*` tag build also refuses to run while `apps/electron/web-keys.json` is an empty list (a dry run does not).

## Desktop web updates (signed app content)

The desktop app can download new web builds from `https://postapad.isaack.dev` without a new installer. The `sign-web` job (inline job in `ci.yml`, environment `web-release`, `contents: read`, no `npm ci`) runs after the web build and signs the deployed `release.json`; the deploy job copies `release.json.sig` next to it.

Signed runs never deploy unsigned. `sign-web` exposes the output `signed` (`true` only when it produced `release.json.sig`); the deploy downloads `web-sig-*` (the signature of any attempt of this run, newest wins) and fails if `signed` is `true` and no signature is found. An unsigned deploy happens only when no key is configured (`signed` is `false`). So if `deploy-pages` fails with a transient error (for example "No artifacts named github-pages-N"), re-running only the failed deploy job is fine: it still finds the signature from the earlier attempt.

What `sign-web` does (`scripts/sign-web.mjs`): checks that every file of the built site matches the `files` list of `release.json` exactly (set, size, SHA-256); if `WEB_SIGNING_KEY` is empty it prints a notice and the site deploys unsigned (desktop apps ignore it); otherwise it signs, then verifies the new signature against `apps/electron/web-keys.json` (a wrong secret fails the job). The key is read from the environment and never printed.

One-time setup by the maintainer: in the repository settings create the environment `web-release` and limit its deployment branches to `main`, so only runs on `main` can read `WEB_SIGNING_KEY` (like the `v*` limit for `shell-release`).

Key ceremony (maintainer, on their own machine):

1. `node scripts/web-signing-keygen.mjs --out <folder outside any git checkout>` creates two ed25519 keys, active and standby (PKCS#8 PEM, owner-only permissions). It prints only public data: role, public key, fingerprint and the JSON line for `web-keys.json`. It refuses a folder inside a repository and never prints a private key.
2. Commit the printed public JSON to `apps/electron/web-keys.json` (at most two entries) and land it on `main` first. Do this before setting the secret: `sign-web` fails when a key is set but `web-keys.json` is empty, so a secret set first breaks every deploy until the list is committed.
3. Store the active key: `gh secret set WEB_SIGNING_KEY --env web-release --repo postapad/postapad < postapad-web-active-<fingerprint>.pem`. Keep the standby PEM offline (password manager or USB); never put it in GitHub.
4. The next deploy from `main` after both steps is signed. Desktop apps built with the keys accept it.

Rotation: ship a desktop release whose `web-keys.json` lists the old active and the new key; once users have installed it, switch the secret to the new key; in a later desktop release drop the old key. After a leak, switch to the standby key at once and ship a shell without the leaked key; apps not yet updated still trust it until they install.

Test keys: `apps/electron/test/fixtures/web-test-{a,b}.pem` are committed on purpose and are for tests only. They are used by unit tests and the Electron e2e (unpackaged, with `POSTAPAD_WEB_TEST_KEYS=1`); a test asserts none of them is in `web-keys.json`, and a packaged app never trusts them. Never use them for a real deploy.

A web build whose `minShell` is above an installed app's `SHELL_API`, or whose CSP hash differs, is not applied by that app; bump `SHELL_API`/`MIN_SHELL` in `packages/core` only when the web code stops detecting the missing feature, and ship the installer first.

## Build rule

The version, commit, and build time must not appear inside bundled JavaScript
(build-stamp rule). They go in `index.html` meta tags and the release manifest only.
