# atetherecords

HCA-gated channel list for vs.izie.top/atetherecords (the page itself is static in `website/public/__subdomains/vs/atetherecords/`).

`all-channels.json` is **not committed** (this repo is public and the point is that the list is only handed to signed-in people). `atetherecords.js` imports it at build time, so put it here before `wrangler deploy`. It is `[[name, members], …]` from `SLACK_TOKEN=… node index/build.mjs --refresh` in IzieStratt/ate-the-records. Without it the deploy fails to bundle.

Secrets: `ATETHERECORDS_OAUTH_CLIENT_ID`, `ATETHERECORDS_OAUTH_CLIENT_SECRET`. HCA app redirect URI: `https://vs.izie.top/atetherecords/auth/callback`.

Test: `node src/atetherecords/atetherecords.test.mjs`
