# lostfm API

Base URL: `https://vs.izie.top/lostfm`. Accounts are identified by a scrobble token (`lfm_…`), shown once when you make one. Send it as `Authorization: Token <token>`. Only a hash is stored.

## Accounts and tokens

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| POST | `/api/token` | browser origin only | Make a scrobble token. Rate limited to 30 new tokens an hour across everyone. |
| POST | `/api/token/delete` | token | Delete the token and every play stored under it. |

## Listening data

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/api/me/stats` | token | Your profile: totals, top artists, tracks and albums for 7d / 30d / 365d / all, daily counts, recent plays, now playing. |
| GET | `/api/inbox?after=N` | token | Raw plays with ids above `N`, 1000 at a time. Use `next` and `more` to page. |
| GET | `/api/stats` | none | izie's public profile snapshot. |
| GET | `/api/history?day=YYYY-MM-DD` | none | Track and artist names with play counts for one UTC day in izie's public profile. No exact times or Connect inbox data. |

The public history endpoint returns `{ "day": "2026-11-30", "tracks": [{ "name": "Creep", "artist": "Radiohead", "plays": 2 }] }`. It retains plays seen in the `recent` list of authorized `/api/stats` snapshots within the activity grid's time range. It cannot reconstruct older days from totals; a day can have a nonzero count in `/api/stats` and no corresponding track details. The public page labels those days and can also use its current public recent snapshot.

`/api/me/stats` response, abridged:

```json
{ "generated_at": 1800000000, "total": 412, "artists": 58, "tracks": 301, "first": 1700000000,
  "periods": { "7d": { "plays": 9, "artists": [{ "name": "Radiohead", "image": "", "url": "", "plays": 4 }],
                       "tracks": [{ "name": "Creep", "artist": "Radiohead", "image": "", "url": "", "plays": 2 }],
                       "albums": [{ "name": "Pablo Honey", "artist": "Radiohead", "image": "", "plays": 3 }] } },
  "daily": { "2026-11-30": 6 }, "recent": [{ "name": "Creep", "artist": "Radiohead", "album": "Pablo Honey", "url": "", "ts": 1800000000, "image": "" }],
  "now_playing": null }
```

## Connecting sources

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| POST | `/api/spotify/start` | browser origin only, token optional | Returns `{ url }` for Spotify's sign-in. With a token, the sign-in links that account. Without one, a new account is made and returned in the callback fragment as `#account=lfm_…`. |
| GET | `/api/spotify/callback` | Spotify redirect | Finishes the sign-in, then redirects to `/lostfm/connect/#account=…`, `#linked=1` or `#error=…`. |
| GET | `/api/spotify/status` | token | `{ connected, status, last_sync, error }` |
| POST | `/api/spotify/disconnect` | token | Stops syncing. Plays already stored are kept. |

Spotify accounts are synced by a cron every five minutes: recently played (`after` cursor, so no duplicates) and currently playing. Each run takes at most 10 accounts. A revoked grant sets `status` to `revoked`.

Operator setup: `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` (already used for artwork), a 32-byte base64 `LOSTFM_KEY` (`openssl rand -base64 32`, set with `wrangler secret put LOSTFM_KEY`), and `https://vs.izie.top/lostfm/api/spotify/callback` added as a redirect URI in the Spotify app.

## ListenBrainz-compatible scrobbling

Scrobblers that accept a custom ListenBrainz URL use the base `https://vs.izie.top/lostfm/1`:

- `GET /1/validate-token` with `Authorization: Token …` returns `{ "valid": true, "user_name": "lostfm" }`.
- `POST /1/submit-listens` takes `single`, `playing_now` or `import` bodies.

[HuddleFM](https://github.com/ingoau/huddlefm) hardcodes `api.listenbrainz.org`. [`huddlefm/listenbrainz-endpoint.patch`](huddlefm/listenbrainz-endpoint.patch) makes that base URL come from `LISTENBRAINZ_ENDPOINT`. With it set to `https://vs.izie.top/lostfm/1`, HuddleFM's ListenBrainz scrobbling sends to lostfm. Its scrobbling tests pass with the patch. The patch isn't upstream yet.

## Errors

JSON `{ "error": "…" }` with a normal status code. ListenBrainz paths use `{ "code": N, "error": "…" }`.
