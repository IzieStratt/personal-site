# /cdn/fonts

Fonts served from izie.top itself instead of third-party font hosts.

- `xkcd-script-latin.woff2` and `xkcd-script-ext.woff2`: [xkcd Script](https://github.com/ipython/xkcd-font), used across the site,
  split in two with `unicode-range` so pages in English only download the latin file (about 47 KB instead of 182 KB).
  `xkcd-script.woff` is the original whole font; nothing links it any more, but old cached pages may still ask for it.
- One folder per Google Fonts family (`poppins/`, `oxygen/`, ...), downloaded from Google Fonts as woff2 files,
  split by script subset (latin, latin-ext, cyrillic, ...) exactly as Google serves them.
- `<page>.css` (`cheese.css`, `chesentir.css`, `chopchop.css`, `shatori.css`, `this-is.css`): the `@font-face`
  rules one vs.izie.top page used to load from fonts.googleapis.com, pointing at the files here.

The Google Fonts families are under the SIL Open Font License 1.1 (Roboto is Apache 2.0);
license texts are on each family's page at fonts.google.com.
