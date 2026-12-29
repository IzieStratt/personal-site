# retro.izie.top

A build of https://github.com/IzieStratt/modern (fork of ingoau/modern), committed to
`website/public/__subdomains/retro/` and gated by `retro.js` to the izie account only.

To update: in the modern repo, fill `.env` (see `.env.example`), run `npm ci && VITE_BASE=/ npm run build`,
then replace `website/public/__subdomains/retro/` with `dist/index.html` and `dist/assets/`.
