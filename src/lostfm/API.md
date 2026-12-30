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
| GET | `/api/inbox?after=N` | token | Raw plays with ids above `N`, 1000 at a time. A play includes `artist_names` (array) when the sender gave separate names. Use `next` and `more` to page. |
| GET | `/api/stats` | none | izie's public profile snapshot. |
| GET | `/api/item?type=track\|artist&artist=X[&name=Y]` | none | izie's plays of one track or artist: `counts` and `ranks` for `7d` / `30d` / `all`, `first`, `last`, up to 10 `recent` plays and (artists) `tracks`. `full: false` means the pushed snapshot has no per-track rows, so only top lists and recent plays are known. |

`/api/me/stats` takes `?tz=America/New_York` to name the `daily` days in that zone (UTC otherwise).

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

## Izie's public listening history

When the owner enables this feed, anyone can read the finished plays in the one configured owner inbox. It does not publish playback state, submission client details, tokens, or any other inbox. Turn off `LOSTFM_IZIE_HISTORY_PUBLIC` to stop fresh reads; this cannot take back copies that clients already downloaded.

- `GET /1/user/izie/listens?count=1000&max_ts=1797887555` returns `{ "payload": { "user_id": "izie", "count": 0, "listens": [], "next_cursor": null } }` when no plays match. The default page size is 25; the maximum is 1000. Results are newest first, strictly before `max_ts` when supplied. Omit the timestamp to start from the latest play. An empty `listens` array means there are no matches.
- A listen contains `listened_at` (Unix seconds) and `track_metadata` (`artist_name`, `track_name`, optional `release_name`, optional `additional_info`). `additional_info.artist_names` is an array when the source supplied structured artist names. Older music-stalker rows only have the original display string; don't split it on commas. `additional_info.spotify_id` is a Spotify track URL when known.
- To page without skipping plays that share a second, use the returned `next_cursor` as `?cursor=...` instead of `max_ts`. A null cursor means there is no older page. A `max_ts`-only client can skip ties at page boundaries because the timestamp is exclusive.
- `GET /1/user/izie/listen-count` returns `{ "payload": { "count": 5285 } }` (example) for the whole published inbox.

### Rollout and backfill

1. Keep `LOSTFM_IZIE_HISTORY_PUBLIC` unset. Create a **dedicated** lostfm inbox that music-stalker does not also import from. Store its raw token in the host's protected `LOSTFM_EXPORT_TOKEN` environment, not in the repo or a command line. Configure `LOSTFM_IZIE_HISTORY_ACCOUNT` in the Worker with the lowercase SHA-256 hex of that dedicated token (not the raw token). Never use a multi-user or private mixed-source inbox for this setting.
2. On the music-stalker host, confirm the path to the owner's `listens.db`. Run `python3 scripts/sync_lostfm_history.py /path/to/listens.db` first. It opens the source database read-only and prints counts only. A collision or invalid row stops before sending anything rather than dropping part of history.
3. Backfill with `python3 scripts/sync_lostfm_history.py /path/to/listens.db --send --state /private/path/lostfm-history-sync.sqlite`. It uses the existing scrobble endpoint, at most 1000 listens per request, no redirects, and records a batch only after a successful response. Rerun the same command with the same inbox and checkpoint to catch new rows, including late imports. Run it from a host-owned timer to keep the feed fresh; keep the timer and checkpoint separate from the private inbox ingestion job.
4. While still disabled, verify that `/api/me/stats` for that dedicated inbox has the expected `total`, separately from the public `/api/stats` snapshot. Enable `LOSTFM_IZIE_HISTORY_PUBLIC` as the string `true` only after scope and counts match. Then verify the anonymous listen-count and at least two pages. For rollback, stop the sync and unset the public switch; this does not touch any private inboxes.
