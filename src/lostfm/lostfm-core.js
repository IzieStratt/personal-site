// Pure parts of the lostfm worker (no Cloudflare imports), so node can test them.
const MAX_LISTENS_PER_SUBMIT = 1000
const FIELD_MAX = 512
const SPOTIFY_TRACK = /^https:\/\/open\.spotify\.com\/track\/[A-Za-z0-9]+$/
export const cleanListenField = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, FIELD_MAX) : '')
const artistNames = (v) => Array.isArray(v) ? v.slice(0, 20).map(cleanListenField).filter(Boolean) : []

/** Validates a ListenBrainz submit-listens body. Returns { type, listens: [{listened_at, artist, track, album}] }. */
export function parseSubmission(body) {
  if (!body || typeof body !== 'object') throw new Error('Invalid JSON.')
  const type = body.listen_type
  if (!['single', 'playing_now', 'import'].includes(type)) throw new Error('listen_type must be single, playing_now or import.')
  if (!Array.isArray(body.payload) || !body.payload.length) throw new Error('payload must be a non-empty list.')
  if (body.payload.length > MAX_LISTENS_PER_SUBMIT) throw new Error('Too many listens in one request.')
  if (type !== 'import' && body.payload.length !== 1) throw new Error(`${type} takes exactly one listen.`)
  const clean = cleanListenField
  const listens = body.payload.map((l) => {
    const m = l?.track_metadata
    const artist = clean(m?.artist_name), track = clean(m?.track_name)
    if (!artist || !track) throw new Error('artist_name and track_name are required.')
    const listened_at = type === 'playing_now' ? null : Number(l.listened_at)
    if (type !== 'playing_now' && !(Number.isInteger(listened_at) && listened_at > 1e9 && listened_at < 1e10)) {
      throw new Error('listened_at must be a unix timestamp in seconds.')
    }
    const info = m.additional_info || {}
    const spotify = typeof info.spotify_id === 'string' && SPOTIFY_TRACK.test(info.spotify_id) ? info.spotify_id : ''
    const origin = clean(info.origin_url)
    const urlOk = /^https:\/\/(music\.apple\.com|open\.spotify\.com|www\.youtube\.com|music\.youtube\.com|soundcloud\.com)\//.test(origin)
    const names = artistNames(info.artist_names)
    return { listened_at, artist, track, album: clean(m.release_name), url: spotify || (urlOk ? origin : ''), player: clean(info.media_player || info.submission_client), ...(names.length ? { artist_names: names } : {}) }
  })
  return { type, listens }
}


const GET_MAX = 1000
const GET_DEFAULT = 25

export function publicPageOptions(params) {
  const integer = (text, min) => {
    if (!/^\d{1,16}$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) < min) throw new Error('Invalid paging parameter.')
    return Number(text)
  }
  const count = params.has('count') ? Math.min(integer(params.get('count'), 1), GET_MAX) : GET_DEFAULT
  const hasBefore = params.has('max_ts')
  const hasCursor = params.has('cursor')
  if (hasBefore && hasCursor) throw new Error('Use max_ts or cursor, not both.')
  if (!hasCursor) return { count, ts: hasBefore ? integer(params.get('max_ts'), 0) : null, id: null }
  const match = /^(\d{1,16})\.(\d{1,16})$/.exec(params.get('cursor'))
  if (!match) throw new Error('Invalid cursor.')
  return { count, ts: integer(match[1], 0), id: integer(match[2], 1) }
}

export function publicListenPage(rows, count) {
  const page = rows.slice(0, count)
  const listens = page.map(({ listened_at, artist, track, album, url, artist_names }) => {
    const track_metadata = { artist_name: artist, track_name: track }
    if (album) track_metadata.release_name = album
    const info = {}
    if (artist_names) {
      const names = artistNames(JSON.parse(artist_names))
      if (names.length) info.artist_names = names
    }
    if (SPOTIFY_TRACK.test(url || '')) info.spotify_id = url
    if (Object.keys(info).length) track_metadata.additional_info = info
    return { listened_at, track_metadata }
  })
  const last = page.at(-1)
  return { count: listens.length, listens, next_cursor: rows.length > count ? `${last.listened_at}.${last.id}` : null }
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
      url: SPOTIFY_TRACK.test(t.external_urls?.spotify || '') ? t.external_urls.spotify : '',
      ...(t.artists?.length ? { artist_names: artistNames(t.artists.map((a) => a?.name)) } : {}),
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
