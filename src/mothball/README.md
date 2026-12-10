# mothball

HCA-gated channel list for vs.izie.top/mothball (the page itself is static in `website/public/__subdomains/vs/mothball/`).

`all-channels.json` is **not committed** (this repo is public and the point is that the list is only handed to signed-in people). `mothball.js` imports it at build time, so put it here before `wrangler deploy`. It is `[[name, members], …]` from `SLACK_TOKEN=… node index/build.mjs --refresh` in IzieStratt/mothball. Without it the deploy fails to bundle.

Secrets: `ATETHERECORDS_OAUTH_CLIENT_ID`, `ATETHERECORDS_OAUTH_CLIENT_SECRET`. HCA app redirect URI: `https://vs.izie.top/mothball/auth/callback`.

Test: `node src/mothball/mothball.test.mjs`
