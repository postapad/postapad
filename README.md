# Postapad

Work in progress. Early scaffold; no usable release yet.

[한국어](README.ko.md)

## Development

```
npm install
npm run typecheck
npm test
npm run build
```

## Deployment

Pushes to `main` deploy to https://postapad.isaack.dev through GitHub Pages, only after the CI job passes (see `.github/workflows/ci.yml`). One-time setup: in the repository settings, set Pages > Source to "GitHub Actions", and add a DNS `CNAME` record for `postapad.isaack.dev` pointing to `postapad.github.io`. The `CNAME` file is shipped from `apps/web/public/`.

## License

MIT, see [LICENSE](LICENSE).
