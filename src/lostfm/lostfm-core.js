// Pure parts of the lostfm worker (no Cloudflare imports), so node can test them.
const MAX_LISTENS_PER_SUBMIT = 1000
const FIELD_MAX = 512

/** Validates a ListenBrainz submit-listens body. Returns { type, listens: [{listened_at, artist, track, album}] }. */
export function parseSubmission(body) {
  if (!body || typeof body !== 'object') throw new Error('Invalid JSON.')
  const type = body.listen_type
  if (!['single', 'playing_now', 'import'].includes(type)) throw new Error('listen_type must be single, playing_now or import.')
  if (!Array.isArray(body.payload) || !body.payload.length) throw new Error('payload must be a non-empty list.')
  if (body.payload.length > MAX_LISTENS_PER_SUBMIT) throw new Error('Too many listens in one request.')
  if (type !== 'import' && body.payload.length !== 1) throw new Error(`${type} takes exactly one listen.`)
  const clean = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, FIELD_MAX) : '')
  const listens = body.payload.map((l) => {
    const m = l?.track_metadata
    const artist = clean(m?.artist_name), track = clean(m?.track_name)
    if (!artist || !track) throw new Error('artist_name and track_name are required.')
    const listened_at = type === 'playing_now' ? null : Number(l.listened_at)
    if (type !== 'playing_now' && !(Number.isInteger(listened_at) && listened_at > 1e9 && listened_at < 1e10)) {
      throw new Error('listened_at must be a unix timestamp in seconds.')
    }
    const info = m.additional_info || {}
    const spotify = typeof info.spotify_id === 'string' && /^https:\/\/open\.spotify\.com\/track\/[A-Za-z0-9]+$/.test(info.spotify_id) ? info.spotify_id : ''
    const origin = clean(info.origin_url)
    const urlOk = /^https:\/\/(music\.apple\.com|open\.spotify\.com|www\.youtube\.com|music\.youtube\.com|soundcloud\.com)\//.test(origin)
    return { listened_at, artist, track, album: clean(m.release_name), url: spotify || (urlOk ? origin : ''), player: clean(info.media_player || info.submission_client) }
  })
  return { type, listens }
}


const PERIOD_DAYS = [['7d', 7], ['30d', 30], ['365d', 365], ['all', null]]
const TOP_N = 25
const RECENT_N = 50

/**
 * Stats for one scrobble-inbox token, aggregated in SQL so the server never loads every listen.
 * `query(sql, binds)` runs a SELECT with positional binds and returns an array of row objects.
 * Output has the same shape the lostfm profile page renders (see lib.js computeStats).
 */
export function inboxStats(query, hash, now) {
  const rows = (sql, ...args) => query(sql, [hash, ...args])
  const totals = rows(
    'SELECT COUNT(*) AS total, COUNT(DISTINCT artist) AS artists, COUNT(DISTINCT artist || char(0) || track) AS tracks, MIN(listened_at) AS first FROM listens WHERE token = ?',
  )[0]
  const periods = {}
  for (const [label, days] of PERIOD_DAYS) {
    const since = days ? now - days * 86400 : 0
    const [{ n }] = rows('SELECT COUNT(*) AS n FROM listens WHERE token = ? AND listened_at >= ?', since)
    const artists = rows(
      'SELECT artist AS name, COUNT(*) AS plays FROM listens WHERE token = ? AND listened_at >= ? GROUP BY artist ORDER BY plays DESC, name LIMIT ?',
      since, TOP_N,
    ).map((r) => ({ name: r.name, image: '', url: '', plays: r.plays }))
    const tracks = rows(
      'SELECT track AS name, artist, MAX(url) AS url, COUNT(*) AS plays FROM listens WHERE token = ? AND listened_at >= ? GROUP BY track, artist ORDER BY plays DESC, name LIMIT ?',
      since, TOP_N,
    ).map((r) => ({ name: r.name, artist: r.artist, image: '', url: r.url || '', plays: r.plays }))
    const albums = rows(
      "SELECT album AS name, artist, COUNT(*) AS plays FROM listens WHERE token = ? AND listened_at >= ? AND album <> '' GROUP BY album, artist ORDER BY plays DESC, name LIMIT ?",
      since, TOP_N,
    ).map((r) => ({ name: r.name, artist: r.artist, image: '', plays: r.plays }))
    periods[label] = { plays: n, artists, tracks, albums }
  }
  const daily = {}
  for (const r of rows(
    "SELECT strftime('%Y-%m-%d', listened_at, 'unixepoch') AS d, COUNT(*) AS n FROM listens WHERE token = ? AND listened_at >= ? GROUP BY d",
    now - 365 * 86400,
  )) daily[r.d] = r.n
  const recent = rows(
    'SELECT track AS name, artist, album, url, listened_at AS ts FROM listens WHERE token = ? ORDER BY listened_at DESC, id DESC LIMIT ?',
    RECENT_N,
  ).map((r) => ({ name: r.name, artist: r.artist, album: r.album || '', url: r.url || '', ts: r.ts, image: '' }))
  return {
    generated_at: now, total: totals.total, artists: totals.artists, tracks: totals.tracks,
    first: totals.first ?? null, periods, daily, recent,
  }
}

/** Spotify recently-played items -> listen rows (start time = played_at minus duration). Pure, so it can be tested. */
export function spotifyRecentToRows(items) {
  const rows = []
  let newest = 0
  for (const it of items || []) {
    const t = it?.track
    const played = Date.parse(it?.played_at)
    if (!t?.name || !Number.isFinite(played)) continue
    newest = Math.max(newest, played)
    rows.push({
      listened_at: Math.floor((played - (t.duration_ms || 0)) / 1000),
      artist: (t.artists || []).map((a) => a?.name).filter(Boolean).join(', ').slice(0, FIELD_MAX),
      track: String(t.name).slice(0, FIELD_MAX),
      album: String(t.album?.name || '').slice(0, FIELD_MAX),
      url: /^https:\/\/open\.spotify\.com\/track\//.test(t.external_urls?.spotify || '') ? t.external_urls.spotify : '',
    })
  }
  return { rows, newest }
}

// the profile page reads name/artist/album/url/image; scrobblers store the listen's track field
export function nowPlayingFor(tok, now, ttl) {
  if (!tok?.now_playing || now - tok.now_playing_at >= ttl) return null
  const n = JSON.parse(tok.now_playing)
  return { name: n.name ?? n.track ?? '', artist: n.artist ?? '', album: n.album ?? '', url: n.url ?? '', image: '' }
}

// Public history is derived only from the already-public snapshot, never Connect inboxes.
export const DAY_SECONDS = 86400
export function dayStart(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null
  const date = new Date(`${day}T00:00:00Z`)
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === day ? +date / 1000 : null
}

export function publicSnapshotRows(snapshot, now) {
  if (!Array.isArray(snapshot?.recent)) return []
  const clean = (value) => typeof value === 'string' ? value.trim().slice(0, 512) : ''
  return snapshot.recent.slice(0, 50).flatMap((row) => {
    const name = clean(row?.name), artist = clean(row?.artist), ts = row?.ts
    if (!name || !artist || !Number.isInteger(ts) || ts < now - 372 * DAY_SECONDS || ts > now + 300) return []
    return [{ ts, artist, name }]
  })
}
