// lostfm (vs.izie.top/lostfm): listening stats + a ListenBrainz-compatible scrobble inbox.
//
//   GET  /lostfm/api/stats            izie's public stats snapshot
//   POST /lostfm/api/stats            music-stalker pushes it (Bearer LOSTFM_TOKEN)
//   POST /lostfm/api/token            make a scrobble token (shown once; we only keep its hash)
//   GET  /lostfm/api/item?type=track|artist&artist=X[&name=Y]   izie's counts, ranks, first/last and recent plays for one thing
//   GET  /lostfm/api/inbox?after=N    pull listens sent with your token (Authorization: Token …)
//   GET  /lostfm/api/me/stats         your profile stats, aggregated on the server (Authorization: Token …)
//   GET  /lostfm/api/artist-image?name=X   artist photo via Spotify search, cached (so Apple Music and import-only users get pictures)
//   GET  /lostfm/api/info?type=artist|track&artist=X[&name=Y]   Spotify / Apple Music listen links and artwork, cached
//   GET  /lostfm/1/validate-token     ListenBrainz-compatible, so scrobbler apps that accept a custom
//   POST /lostfm/1/submit-listens     ListenBrainz URL (Web Scrobbler, Pano Scrobbler, …) can send plays here
//   GET  /lostfm/1/user/izie/listens  opted-in owner history (disabled by default)
//   GET  /lostfm/1/user/izie/listen-count
//
// Everything lives in one SQLite-backed Durable Object: the free plan caps KV at 1,000 writes a day,
// which a 2-minute stats push alone would nearly use up.
import { DurableObject } from 'cloudflare:workers'
import { parseSubmission, inboxStats, spotifyRecentToRows, nowPlayingFor, publicPageOptions, publicListenPage, itemStats, validTimeZone } from './lostfm-core.js'

const MAX_STATS_BYTES = 2_000_000
const MAX_SUBMIT_BYTES = 1_000_000
const MAX_LISTENS_PER_TOKEN = 200_000
const TOKENS_PER_HOUR = 30 // across everyone, to stop someone filling storage with tokens
const NOW_PLAYING_TTL = 15 * 60
const ARTIST_LOOKUPS_PER_HOUR = 600 // across everyone; cached answers don't count
const ARTIST_RETRY = 7 * 86400
const ARTIST_FAIL_RETRY = 3600 // a failed lookup is retried after an hour, not on every visit
const SPOTIFY_IMAGE = /^https:\/\/i\.scdn\.co\/image\/[a-f0-9]+$/
const SPOTIFY_SCOPES = 'user-read-currently-playing user-read-recently-played'
const STATE_TTL = 600 // a Spotify sign-in must come back within ten minutes
const SIGNINS_PER_HOUR = 60 // across everyone, like TOKENS_PER_HOUR
const SYNC_EVERY = 240 // seconds between pulls for one account
const SYNC_BATCH = 10 // accounts per cron run; each pull costs a few subrequests, and the free plan caps them at 50 a run

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra },
  })
// ListenBrainz clients expect {code, error} bodies on failure
const lbError = (status, error) => json({ code: status, error }, status)

export async function handleLostfm(request, env, url) {
  const path = url.pathname.replace(/^\/lostfm/, '')
  const stub = env.LOSTFM_STORE.get(env.LOSTFM_STORE.idFromName('main'))

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() })
  }

  if (path === '/api/stats') {
    if (request.method === 'GET') {
      const body = await stub.getStats()
      return new Response(body || '{}', {
        status: body ? 200 : 404,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' },
      })
    }
    if (request.method === 'POST') {
      if (!env.LOSTFM_TOKEN || !(await sameText(request.headers.get('authorization') || '', `Bearer ${env.LOSTFM_TOKEN}`))) {
        return new Response('unauthorized', { status: 401 })
      }
      const text = await readCapped(request, MAX_STATS_BYTES)
      if (text === null) return new Response('too large', { status: 413 })
      let data
      try {
        data = JSON.parse(text)
        if (typeof data !== 'object' || data === null || typeof data.total !== 'number') throw new Error('shape')
      } catch {
        return new Response('bad json', { status: 400 })
      }
      // the per-track rows are only for /api/item: keep them out of the profile response the page polls
      const { library, ...profile } = data
      await stub.putStats(JSON.stringify(profile), Array.isArray(library) ? JSON.stringify(library) : null)
      return new Response('ok')
    }
    return methodNotAllowed('GET, POST')
  }

  if (path === '/api/token') {
    if (request.method !== 'POST') return methodNotAllowed('POST')
    // only from our own page: a cross-site form can't read the token, but it shouldn't burn the hourly budget either
    if (request.headers.get('origin') !== url.origin) return json({ error: 'forbidden' }, 403)
    const token = `lfm_${b64url(crypto.getRandomValues(new Uint8Array(24)))}`
    const ok = await stub.createToken(await sha256(token))
    if (!ok) return json({ error: 'too many new tokens right now, try again in an hour' }, 429)
    return json({ token })
  }

  if (path === '/api/artist-image') {
    if (request.method !== 'GET') return methodNotAllowed('GET')
    const name = (url.searchParams.get('name') || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200)
    if (!name) return json({ error: 'name is required' }, 400)
    const image = await stub.artistImage(name, Math.floor(Date.now() / 1000))
    return json({ image: image || '' }, 200, { 'cache-control': image ? 'public, max-age=86400' : 'public, max-age=3600' })
  }

  // izie's own numbers for one track or artist
  if (path === '/api/item') {
    if (request.method !== 'GET') return methodNotAllowed('GET')
    const clean = (k) => (url.searchParams.get(k) || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 512)
    const type = url.searchParams.get('type') === 'track' ? 'track' : 'artist'
    const artist = clean('artist'), name = clean('name')
    if (!artist || (type === 'track' && !name)) return json({ error: 'artist (and name for tracks) are required' }, 400)
    const item = await stub.item({ type, artist, name })
    return item ? json(item) : json({ error: 'no stats yet' }, 404)
  }

  if (path === '/api/info') {
    if (request.method !== 'GET') return methodNotAllowed('GET')
    const clean = (k) => (url.searchParams.get(k) || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200)
    const type = url.searchParams.get('type') === 'track' ? 'track' : 'artist'
    const artist = clean('artist'), name = clean('name')
    if (!artist || (type === 'track' && !name)) return json({ error: 'artist (and name for tracks) are required' }, 400)
    const info = await stub.info(type, artist, name, Math.floor(Date.now() / 1000))
    return json(info, 200, { 'cache-control': 'public, max-age=3600' })
  }

  const historyRoute = /^\/1\/user\/izie\/(listens|listen-count)$/.exec(path)
  if (historyRoute) {
    const hash = env.LOSTFM_IZIE_HISTORY_ACCOUNT
    const headers = { 'access-control-allow-origin': '*' }
    const respond = (body, status = 200) => json(body, status, headers)
    if (env.LOSTFM_IZIE_HISTORY_PUBLIC !== 'true' || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
      return respond({ code: 404, error: 'User not found.' }, 404)
    }
    if (request.method !== 'GET') return methodNotAllowed('GET')
    if (historyRoute[1] === 'listen-count') {
      const count = await stub.publicHistoryCount(hash)
      return count === null ? respond({ code: 404, error: 'User not found.' }, 404) : respond({ payload: { count } })
    }
    let page
    try {
      page = publicPageOptions(url.searchParams)
    } catch (e) {
      return respond({ code: 400, error: e.message }, 400)
    }
    const result = await stub.publicHistory(hash, page)
    return result === null ? respond({ code: 404, error: 'User not found.' }, 404) : respond({ payload: { user_id: 'izie', ...result } })
  }

  const token = readToken(request, url)

  if (path.startsWith('/api/spotify/')) return handleSpotify(request, env, url, stub, token)

  if (path === '/1/validate-token') {
    if (!token) return json({ code: 200, message: 'Token invalid.', valid: false })
    const valid = await stub.tokenExists(await sha256(token))
    return json(valid ? { code: 200, message: 'Token valid.', valid: true, user_name: 'lostfm' } : { code: 200, message: 'Token invalid.', valid: false })
  }

  if (path === '/1/submit-listens') {
    if (request.method !== 'POST') return methodNotAllowed('POST')
    if (!token) return lbError(401, 'You need to provide an Authorization header.')
    const text = await readCapped(request, MAX_SUBMIT_BYTES)
    if (text === null) return lbError(413, 'Payload too large.')
    let parsed
    try {
      parsed = parseSubmission(JSON.parse(text))
    } catch (e) {
      return lbError(400, e.message || 'Invalid JSON.')
    }
    const res = await stub.submit(await sha256(token), parsed, Math.floor(Date.now() / 1000))
    if (res === 'bad-token') return lbError(401, 'Invalid authorization token.')
    if (res === 'full') return lbError(429, 'This token has stored too many listens.')
    return json({ status: 'ok' }, 200, corsHeaders())
  }

  if (path === '/api/inbox') {
    if (request.method !== 'GET') return methodNotAllowed('GET')
    if (!token) return json({ error: 'missing token' }, 401)
    const after = Math.max(0, Number.parseInt(url.searchParams.get('after') || '0', 10) || 0)
    const res = await stub.inbox(await sha256(token), after, Math.floor(Date.now() / 1000))
    if (!res) return json({ error: 'invalid token' }, 401)
    return json(res)
  }

  if (path === '/api/me/stats') {
    if (request.method !== 'GET') return methodNotAllowed('GET')
    if (!token) return json({ error: 'missing token' }, 401)
    const res = await stub.myStats(await sha256(token), Math.floor(Date.now() / 1000), validTimeZone(url.searchParams.get('tz')))
    if (!res) return json({ error: 'invalid token' }, 401)
    return json(res)
  }

  if (path === '/api/token/delete') {
    if (request.method !== 'POST') return methodNotAllowed('POST')
    if (!token) return json({ error: 'missing token' }, 401)
    await stub.deleteToken(await sha256(token))
    return json({ status: 'ok' })
  }

  return json({ error: 'not found' }, 404)
}

// Spotify linked on the server: the account keeps syncing without anyone's browser open.
// Refresh tokens are encrypted with LOSTFM_KEY (32 random bytes, base64) before they reach storage.
async function handleSpotify(request, env, url, stub, token) {
  const path = url.pathname.replace(/^\/lostfm/, '')
  const now = Math.floor(Date.now() / 1000)
  const back = (frag) => Response.redirect(`${url.origin}/lostfm/connect/#${frag}`, 302)

  if (path === '/api/spotify/status') {
    if (request.method !== 'GET') return methodNotAllowed('GET')
    if (!token) return json({ error: 'missing token' }, 401)
    const s = await stub.spotifyStatus(await sha256(token))
    return s ? json(s) : json({ error: 'invalid token' }, 401)
  }

  if (path === '/api/spotify/start') {
    if (request.method !== 'POST') return methodNotAllowed('POST')
    if (request.headers.get('origin') !== url.origin) return json({ error: 'forbidden' }, 403)
    if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET || !env.LOSTFM_KEY) {
      return json({ error: 'Spotify linking is not set up on this server yet' }, 503)
    }
    // with a token, the sign-in links that account; without one, the callback makes a new account
    let account = ''
    if (token) {
      account = await sha256(token)
      if (!(await stub.tokenExists(account))) return json({ error: 'invalid token' }, 401)
    }
    const state = b64url(crypto.getRandomValues(new Uint8Array(24)))
    if (!(await stub.saveSpotifyState(await sha256(state), account, now))) {
      return json({ error: 'too many Spotify sign-ins right now, try again in an hour' }, 429)
    }
    const auth = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
      client_id: env.SPOTIFY_CLIENT_ID, response_type: 'code', scope: SPOTIFY_SCOPES, state,
      redirect_uri: `${url.origin}/lostfm/api/spotify/callback`,
    })
    return json({ url: auth })
  }

  if (path === '/api/spotify/callback') {
    if (request.method !== 'GET') return methodNotAllowed('GET')
    if (url.searchParams.get('error')) return back(`error=${encodeURIComponent(url.searchParams.get('error') === 'access_denied' ? 'You cancelled the Spotify sign-in.' : 'Spotify sign-in failed.')}`)
    const code = url.searchParams.get('code') || ''
    const pending = await stub.takeSpotifyState(await sha256(url.searchParams.get('state') || ''), now)
    if (!pending || !code) return back(`error=${encodeURIComponent('That Spotify sign-in expired. Try connecting again.')}`)
    const grant = await spotifyTokens(env, { grant_type: 'authorization_code', code, redirect_uri: `${url.origin}/lostfm/api/spotify/callback` })
    if (!grant.ok || !grant.body.refresh_token) return back(`error=${encodeURIComponent('Spotify didn\'t give us a login. Try again.')}`)
    const sealed = await seal(env.LOSTFM_KEY, grant.body.refresh_token)
    const fresh = pending.account ? null : `lfm_${b64url(crypto.getRandomValues(new Uint8Array(24)))}`
    const linked = await stub.linkSpotify(pending.account || await sha256(fresh), !pending.account, sealed, now)
    if (!linked) return back(`error=${encodeURIComponent('Too many new accounts right now, try again in an hour.')}`)
    return back(fresh ? `account=${fresh}` : 'linked=1')
  }

  if (path === '/api/spotify/disconnect') {
    if (request.method !== 'POST') return methodNotAllowed('POST')
    if (!token) return json({ error: 'missing token' }, 401)
    await stub.unlinkSpotify(await sha256(token))
    return json({ status: 'ok' })
  }

  return json({ error: 'not found' }, 404)
}

// Called by the every-five-minutes cron (worker.js scheduled).
export async function syncLostfmSpotify(env) {
  const stub = env.LOSTFM_STORE.get(env.LOSTFM_STORE.idFromName('main'))
  return stub.syncSpotifyDue(Math.floor(Date.now() / 1000))
}

async function spotifyTokens(env, params) {
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      authorization: `Basic ${btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`)}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(8000),
  })
  return { ok: r.ok, status: r.status, body: await r.json().catch(() => ({})) }
}

async function aesKey(secret) {
  const raw = Uint8Array.from(atob(secret), (c) => c.charCodeAt(0))
  if (raw.length !== 32) throw new Error('LOSTFM_KEY must be 32 random bytes, base64 encoded')
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
}
async function seal(secret, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(secret), new TextEncoder().encode(text)))
  const out = new Uint8Array(iv.length + ct.length)
  out.set(iv)
  out.set(ct, iv.length)
  return btoa(String.fromCharCode(...out))
}
async function open(secret, sealed) {
  const all = Uint8Array.from(atob(sealed), (c) => c.charCodeAt(0))
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12) }, await aesKey(secret), all.slice(12))
  return new TextDecoder().decode(pt)
}

export class LostfmStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, created INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0,
        now_playing TEXT, now_playing_at INTEGER);
      CREATE TABLE IF NOT EXISTS listens (id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT NOT NULL, listened_at INTEGER NOT NULL,
        artist TEXT NOT NULL, track TEXT NOT NULL, album TEXT, url TEXT, player TEXT, artist_names TEXT, UNIQUE(token, listened_at, track));
      CREATE INDEX IF NOT EXISTS listens_token_id ON listens(token, id);
      CREATE INDEX IF NOT EXISTS listens_token_time_id ON listens(token, listened_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS artists (name TEXT PRIMARY KEY, image TEXT, fetched_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS info (key TEXT PRIMARY KEY, data TEXT NOT NULL, fetched_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS lookups (at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS spotify_states (hash TEXT PRIMARY KEY, account TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS spotify_sources (token TEXT PRIMARY KEY, refresh TEXT NOT NULL, access TEXT, access_exp INTEGER NOT NULL DEFAULT 0,
        cursor INTEGER NOT NULL DEFAULT 0, last_sync INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'ok', error TEXT);
    `)
    if (!this.sql.exec('PRAGMA table_info(listens)').toArray().some(({ name }) => name === 'artist_names')) {
      this.sql.exec('ALTER TABLE listens ADD COLUMN artist_names TEXT')
    }
  }

  publicHistoryCount(hash) {
    return this.sql.exec('SELECT count FROM tokens WHERE hash = ?', hash).toArray()[0]?.count ?? null
  }

  publicHistory(hash, { count, ts, id }) {
    if (!this.tokenExists(hash)) return null
    const base = 'SELECT id, listened_at, artist, track, album, url, artist_names FROM listens WHERE token = ?'
    const order = ' ORDER BY listened_at DESC, id DESC LIMIT ?'
    const rows = id !== null
      ? this.sql.exec(`${base} AND (listened_at, id) < (?, ?)${order}`, hash, ts, id, count + 1)
      : ts !== null
        ? this.sql.exec(`${base} AND listened_at < ?${order}`, hash, ts, count + 1)
        : this.sql.exec(`${base}${order}`, hash, count + 1)
    return publicListenPage(rows.toArray(), count)
  }

  async artistImage(name, now) {
    const key = name.toLowerCase()
    const cached = this.sql.exec('SELECT image, fetched_at FROM artists WHERE name = ?', key).toArray()[0]
    if (cached && (cached.image || now - cached.fetched_at < ARTIST_RETRY)) return cached.image
    if (!this.env.SPOTIFY_CLIENT_ID || !this.env.SPOTIFY_CLIENT_SECRET) return ''
    this.sql.exec('DELETE FROM lookups WHERE at < ?', now - 3600)
    if (this.sql.exec('SELECT COUNT(*) c FROM lookups').one().c >= ARTIST_LOOKUPS_PER_HOUR) return ''
    this.sql.exec('INSERT INTO lookups (at) VALUES (?)', now)
    const lead = name.split(', ')[0]
    let image = ''
    try {
      const token = await this.appToken(now)
      const r = await fetch(`https://api.spotify.com/v1/search?${new URLSearchParams({ q: lead, type: 'artist', limit: '5' })}`, {
        headers: { authorization: `Bearer ${token}` },
      })
      if (!r.ok) { this.rememberFailure(key, now); return '' }
      const items = (await r.json())?.artists?.items || []
      const match = items.find((a) => (a?.name || '').toLowerCase() === lead.toLowerCase())
      const imgs = (match?.images || []).filter((i) => SPOTIFY_IMAGE.test(i?.url || ''))
      const big = imgs.filter((i) => (i.width || 0) >= 300)
      image = (big.length ? big.at(-1) : imgs[0])?.url || ''
    } catch {
      this.rememberFailure(key, now)
      return ''
    }
    this.sql.exec('INSERT INTO artists (name, image, fetched_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET image = excluded.image, fetched_at = excluded.fetched_at', key, image, now)
    return image
  }

  // artist/track page data: where to listen (Spotify, Apple Music) and artwork
  async info(type, artist, name, now) {
    const key = `${type}\u0000${artist.toLowerCase()}\u0000${name.toLowerCase()}`
    const cached = this.sql.exec('SELECT data, fetched_at FROM info WHERE key = ?', key).toArray()[0]
    if (cached) {
      const d = JSON.parse(cached.data)
      if (now - cached.fetched_at < (d.partial ? ARTIST_FAIL_RETRY : ARTIST_RETRY)) return d
    }
    this.sql.exec('DELETE FROM lookups WHERE at < ?', now - 3600)
    if (this.sql.exec('SELECT COUNT(*) c FROM lookups').one().c >= ARTIST_LOOKUPS_PER_HOUR) return cached ? JSON.parse(cached.data) : { type, artist, name, partial: true }
    this.sql.exec('INSERT INTO lookups (at) VALUES (?)', now)
    const lead = artist.split(', ')[0]
    const [sp, am] = await Promise.all([
      this.spotifyLink(type, lead, name, now).catch(() => null),
      appleLink(type, lead, name).catch(() => null),
    ])
    const data = {
      type, artist, name,
      image: sp?.image || am?.image || '',
      spotify: sp?.url || '', apple: am?.url || '',
      partial: !sp && !am,
    }
    this.sql.exec('INSERT INTO info (key, data, fetched_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at', key, JSON.stringify(data), now)
    return data
  }

  async spotifyLink(type, lead, name, now) {
    if (!this.env.SPOTIFY_CLIENT_ID || !this.env.SPOTIFY_CLIENT_SECRET) return null
    const token = await this.appToken(now)
    const q = type === 'track' ? `track:${name} artist:${lead}` : lead
    const r = await fetch(`https://api.spotify.com/v1/search?${new URLSearchParams({ q, type, limit: '5' })}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(4000) })
    if (!r.ok) return null
    const items = (await r.json())?.[`${type}s`]?.items || []
    const want = (type === 'track' ? name : lead).toLowerCase()
    const m = items.find((i) => (i?.name || '').toLowerCase() === want) || items[0]
    const url = m?.external_urls?.spotify
    if (!url || !/^https:\/\/open\.spotify\.com\//.test(url)) return null
    const imgs = ((type === 'track' ? m.album?.images : m.images) || []).filter((i) => SPOTIFY_IMAGE.test(i?.url || ''))
    return { url, image: (imgs.find((i) => (i.width || 0) <= 640 && (i.width || 0) >= 300) || imgs[0])?.url || '' }
  }

  rememberFailure(key, now) {
    // stored as an old "no image" answer, so the normal retry window comes round in ARTIST_FAIL_RETRY
    this.sql.exec('INSERT INTO artists (name, image, fetched_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET fetched_at = excluded.fetched_at WHERE artists.image = \'\'', key, '', now - ARTIST_RETRY + ARTIST_FAIL_RETRY)
  }

  async appToken(now) {
    const row = this.sql.exec('SELECT v FROM kv WHERE k = ?', 'spotify_app_token').toArray()[0]
    if (row) {
      const t = JSON.parse(row.v)
      if (t.expires > now + 60) return t.token
    }
    const r = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: { authorization: `Basic ${btoa(`${this.env.SPOTIFY_CLIENT_ID}:${this.env.SPOTIFY_CLIENT_SECRET}`)}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
    })
    if (!r.ok) throw new Error(`spotify token ${r.status}`)
    const body = await r.json()
    this.sql.exec('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', 'spotify_app_token', JSON.stringify({ token: body.access_token, expires: now + (body.expires_in || 3600) }))
    return body.access_token
  }

  getStats() {
    return this.sql.exec('SELECT v FROM kv WHERE k = ?', 'stats').toArray()[0]?.v ?? null
  }

  putStats(text, library = null) {
    const put = 'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'
    this.sql.exec(put, 'stats', text)
    if (library) this.sql.exec(put, 'library', library)
    else this.sql.exec('DELETE FROM kv WHERE k = ?', 'library')
  }

  item(query) {
    const stats = this.getStats()
    if (!stats) return null
    const library = this.sql.exec('SELECT v FROM kv WHERE k = ?', 'library').toArray()[0]?.v
    return itemStats(JSON.parse(stats), library ? JSON.parse(library) : null, query)
  }

  createToken(hash) {
    const now = Math.floor(Date.now() / 1000)
    const recent = this.sql.exec('SELECT COUNT(*) c FROM tokens WHERE created > ?', now - 3600).one().c
    if (recent >= TOKENS_PER_HOUR) return false
    this.sql.exec('INSERT INTO tokens (hash, created) VALUES (?, ?)', hash, now)
    return true
  }

  tokenExists(hash) {
    return this.sql.exec('SELECT 1 FROM tokens WHERE hash = ?', hash).toArray().length > 0
  }

  deleteToken(hash) {
    // the Spotify link goes too, or the cron sync would keep collecting plays for a deleted token
    this.sql.exec('DELETE FROM spotify_sources WHERE token = ?', hash)
    this.sql.exec('DELETE FROM listens WHERE token = ?', hash)
    this.sql.exec('DELETE FROM tokens WHERE hash = ?', hash)
  }

  myStats(hash, now, timeZone) {
    if (!this.tokenRow(hash)) return null
    const query = (sql, binds) => this.sql.exec(sql, ...binds).toArray()
    const out = inboxStats(query, hash, now, timeZone)
    const tok = this.sql.exec('SELECT now_playing, now_playing_at FROM tokens WHERE hash = ?', hash).toArray()[0]
    out.now_playing = nowPlayingFor(tok, now, NOW_PLAYING_TTL)
    return out
  }

  tokenRow(hash) {
    return this.sql.exec('SELECT 1 FROM tokens WHERE hash = ?', hash).toArray()[0] || null
  }

  saveSpotifyState(hash, account, now) {
    this.sql.exec('DELETE FROM spotify_states WHERE created < ?', now - STATE_TTL)
    const recent = this.sql.exec('SELECT COUNT(*) c FROM spotify_states WHERE created > ?', now - 3600).one().c
    if (recent >= SIGNINS_PER_HOUR) return false
    this.sql.exec('INSERT INTO spotify_states (hash, account, created) VALUES (?, ?, ?)', hash, account, now)
    return true
  }

  takeSpotifyState(hash, now) {
    const row = this.sql.exec('SELECT account, created FROM spotify_states WHERE hash = ?', hash).toArray()[0]
    this.sql.exec('DELETE FROM spotify_states WHERE hash = ?', hash)
    return row && now - row.created <= STATE_TTL ? { account: row.account } : null
  }

  // creates the account when `create` is set (same hourly budget as tokens), then stores the sealed refresh token
  linkSpotify(hash, create, refresh, now) {
    if (create) {
      const recent = this.sql.exec('SELECT COUNT(*) c FROM tokens WHERE created > ?', now - 3600).one().c
      if (recent >= TOKENS_PER_HOUR) return false
      this.sql.exec('INSERT INTO tokens (hash, created) VALUES (?, ?)', hash, now)
    } else if (!this.tokenRow(hash)) return false
    this.sql.exec(
      "INSERT INTO spotify_sources (token, refresh, status) VALUES (?, ?, 'ok') ON CONFLICT(token) DO UPDATE SET refresh = excluded.refresh, status = 'ok', error = NULL",
      hash, refresh,
    )
    return true
  }

  unlinkSpotify(hash) {
    this.sql.exec('DELETE FROM spotify_sources WHERE token = ?', hash)
  }

  spotifyStatus(hash) {
    if (!this.tokenRow(hash)) return null
    const s = this.sql.exec('SELECT status, last_sync, error FROM spotify_sources WHERE token = ?', hash).toArray()[0]
    return { connected: !!s && s.status === 'ok', status: s?.status ?? null, last_sync: s?.last_sync || null, error: s?.error ?? null }
  }

  async syncSpotifyDue(now) {
    // links left behind by tokens deleted before deleteToken removed them, and what they collected since
    for (const { token } of this.sql.exec('SELECT token FROM spotify_sources WHERE token NOT IN (SELECT hash FROM tokens)').toArray()) this.deleteToken(token)
    const due = this.sql.exec("SELECT token FROM spotify_sources WHERE status = 'ok' AND last_sync <= ? ORDER BY last_sync LIMIT ?", now - SYNC_EVERY, SYNC_BATCH).toArray()
    for (const { token } of due) {
      try {
        await this.syncSpotifySource(token, now)
      } catch (e) {
        this.sql.exec('UPDATE spotify_sources SET last_sync = ?, error = ? WHERE token = ?', now, String(e?.message || e).slice(0, 200), token)
      }
    }
    return due.length
  }

  async syncSpotifySource(token, now) {
    const src = this.sql.exec('SELECT refresh, access, access_exp, cursor FROM spotify_sources WHERE token = ?', token).toArray()[0]
    if (!src) return
    let access = src.access
    if (!access || src.access_exp <= now + 30) {
      const grant = await spotifyTokens(this.env, { grant_type: 'refresh_token', refresh_token: await open(this.env.LOSTFM_KEY, src.refresh) })
      if (!grant.ok) {
        if (grant.body.error === 'invalid_grant') {
          this.sql.exec("UPDATE spotify_sources SET status = 'revoked', error = ?, last_sync = ? WHERE token = ?", 'Spotify access was removed. Connect again.', now, token)
          return
        }
        throw new Error(`spotify token ${grant.status}`)
      }
      access = grant.body.access_token
      const refresh = grant.body.refresh_token ? await seal(this.env.LOSTFM_KEY, grant.body.refresh_token) : src.refresh
      this.sql.exec('UPDATE spotify_sources SET access = ?, access_exp = ?, refresh = ? WHERE token = ?', access, now + (grant.body.expires_in || 3600), refresh, token)
    }
    const api = async (path) => {
      const r = await fetch(`https://api.spotify.com/v1${path}`, { headers: { authorization: `Bearer ${access}` }, signal: AbortSignal.timeout(8000) })
      if (r.status === 204) return null
      if (!r.ok) throw new Error(`spotify ${r.status}`)
      return r.json()
    }
    const recent = await api(`/me/player/recently-played?limit=50${src.cursor ? `&after=${src.cursor}` : ''}`)
    // the token can be deleted, or Spotify disconnected, while Spotify is answering
    if (!this.tokenExists(token) || !this.sql.exec('SELECT 1 FROM spotify_sources WHERE token = ?', token).toArray().length) return
    const { rows, newest } = spotifyRecentToRows(recent?.items)
    let added = 0
    for (const l of rows) {
      // Cloudflare rowsWritten also counts index writes. RETURNING counts only new plays.
      added += this.sql.exec(
        'INSERT OR IGNORE INTO listens (token, listened_at, artist, track, album, url, player, artist_names) VALUES (?,?,?,?,?,?,?,?) RETURNING id',
        token, l.listened_at, l.artist, l.track, l.album, l.url, 'spotify', l.artist_names?.length ? JSON.stringify(l.artist_names) : null,
      ).toArray().length
    }
    if (added) this.sql.exec('UPDATE tokens SET count = count + ? WHERE hash = ?', added, token)
    const cur = await api('/me/player/currently-playing')
    const it = cur?.is_playing && cur.currently_playing_type === 'track' ? cur.item : null
    const np = it ? JSON.stringify({
      name: it.name, artist: (it.artists || []).map((a) => a.name).join(', '), album: it.album?.name || '',
      url: /^https:\/\/open\.spotify\.com\/track\//.test(it.external_urls?.spotify || '') ? it.external_urls.spotify : '', image: '',
    }) : null
    this.sql.exec('UPDATE tokens SET now_playing = ?, now_playing_at = ? WHERE hash = ?', np, now, token)
    this.sql.exec('UPDATE spotify_sources SET cursor = ?, last_sync = ?, error = NULL WHERE token = ?', Math.max(src.cursor, newest), now, token)
  }

  submit(hash, { type, listens }, now) {
    const row = this.sql.exec('SELECT count FROM tokens WHERE hash = ?', hash).toArray()[0]
    if (!row) return 'bad-token'
    if (type === 'playing_now') {
      this.sql.exec('UPDATE tokens SET now_playing = ?, now_playing_at = ? WHERE hash = ?', JSON.stringify(listens[0]), now, hash)
      return 'ok'
    }
    if (row.count + listens.length > MAX_LISTENS_PER_TOKEN) return 'full'
    let added = 0
    for (const l of listens) {
      added += this.sql.exec(
        'INSERT OR IGNORE INTO listens (token, listened_at, artist, track, album, url, player, artist_names) VALUES (?,?,?,?,?,?,?,?) RETURNING id',
        hash, l.listened_at, l.artist, l.track, l.album, l.url, l.player, l.artist_names?.length ? JSON.stringify(l.artist_names) : null,
      ).toArray().length
    }
    // a finished play ends whatever was "now playing"
    this.sql.exec('UPDATE tokens SET count = count + ?, now_playing = NULL WHERE hash = ?', added, hash)
    return 'ok'
  }

  inbox(hash, after, now) {
    const tok = this.sql.exec('SELECT now_playing, now_playing_at FROM tokens WHERE hash = ?', hash).toArray()[0]
    if (!tok) return null
    const listens = this.sql.exec(
      'SELECT id, listened_at, artist, track, album, url, player, artist_names FROM listens WHERE token = ? AND id > ? ORDER BY id LIMIT 1000',
      hash, after,
    ).toArray().map(({ artist_names, ...l }) => (artist_names ? { ...l, artist_names: JSON.parse(artist_names) } : l))
    const np = tok.now_playing && now - tok.now_playing_at < NOW_PLAYING_TTL ? JSON.parse(tok.now_playing) : null
    return { listens, next: listens.length ? listens.at(-1).id : after, more: listens.length === 1000, now_playing: np }
  }
}

function readToken(request, url) {
  const auth = request.headers.get('authorization') || ''
  const m = auth.match(/^(?:Token|Bearer)\s+(\S{10,200})$/i)
  if (m) return m[1]
  return null
}

async function readCapped(request, max) {
  const len = Number(request.headers.get('content-length') || 0)
  if (len > max) return null
  const text = await request.text()
  return text.length > max ? null : text
}

function methodNotAllowed(allow) {
  return new Response('method not allowed', { status: 405, headers: { allow } })
}

function corsHeaders() {
  // scrobbler extensions post from their own origin; the token is the only credential, no cookies
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-max-age': '86400',
  }
}

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

// constant-time compare via hashing both sides
async function sameText(a, b) {
  const enc = new TextEncoder()
  const [ha, hb] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', enc.encode(s))))
  const x = new Uint8Array(ha), y = new Uint8Array(hb)
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i]
  return diff === 0
}

async function appleLink(type, artist, name) {
  const term = type === 'track' ? `${artist} ${name}` : artist
  const entity = type === 'track' ? 'song' : 'musicArtist'
  const r = await fetch(`https://itunes.apple.com/search?${new URLSearchParams({ term, entity, limit: '5' })}`, { signal: AbortSignal.timeout(4000) })
  if (!r.ok) return null
  const results = (await r.json())?.results || []
  const m = type === 'track'
    ? results.find((x) => (x.trackName || '').toLowerCase() === name.toLowerCase() && (x.artistName || '').toLowerCase().includes(artist.toLowerCase())) || results[0]
    : results.find((x) => (x.artistName || '').toLowerCase() === artist.toLowerCase()) || results[0]
  const url = type === 'track' ? m?.trackViewUrl : m?.artistLinkUrl
  if (!url || !/^https:\/\/music\.apple\.com\//.test(url)) return null
  const art = (m.artworkUrl100 || '').replace(/100x100/, '600x600')
  return { url, image: /^https:\/\/[^/]*mzstatic\.com\//.test(art) ? art : '' }
}
