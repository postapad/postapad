# Postapad

Work in progress. Early scaffold; no usable release yet.

[한국어](README.ko.md)

## Desktop app

Postapad also runs as a desktop app for Windows, macOS and Linux that keeps your notes as plain Markdown files in a folder you choose. See [Postapad for desktop](docs/desktop/README.md) for installing the (unsigned) builds, the vault folder, what is stored where, opening files with it, updates and uninstalling.

## Development

```
npm install
npm run typecheck
npm test
npm run build
```

## Deployment

Pushes to `main` deploy to https://postapad.isaack.dev through GitHub Pages, only after the aggregate `pwa-critical-ok` check passes (the checks the web app depends on; formatting, commit messages and the desktop/Rust jobs report separately in `non-critical-ok`, which turns the run red but does not block the deploy) and only if the commit is still the head of `main` (see `.github/workflows/ci.yml`; the deployed files are the exact build that smoke and contrast tested). One-time setup: in the repository settings, set Pages > Source to "GitHub Actions", and add a DNS `CNAME` record for `postapad.isaack.dev` pointing to `postapad.github.io`. The `CNAME` file is shipped from `apps/web/public/`.

## License

MIT, see [LICENSE](LICENSE).
