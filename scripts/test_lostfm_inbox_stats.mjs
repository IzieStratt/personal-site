// node --test scripts/test_lostfm_inbox_stats.mjs
// Runs the server-side stats aggregation against a real SQLite database with the same schema as LostfmStore.
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { inboxStats } from '../src/lostfm/lostfm-core.js'

const NOW = 1_800_000_000
const DAY = 86400

function db() {
  const d = new DatabaseSync(':memory:')
  d.exec(`
    CREATE TABLE tokens (hash TEXT PRIMARY KEY, created INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0, now_playing TEXT, now_playing_at INTEGER);
    CREATE TABLE listens (id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT NOT NULL, listened_at INTEGER NOT NULL,
      artist TEXT NOT NULL, track TEXT NOT NULL, album TEXT, url TEXT, player TEXT, UNIQUE(token, listened_at, track));
  `)
  d.prepare('INSERT INTO tokens (hash, created) VALUES (?, ?)').run('me', NOW)
  d.prepare('INSERT INTO tokens (hash, created) VALUES (?, ?)').run('other', NOW)
  return d
}
const add = (d, token, ts, artist, track, album = '', url = '') =>
  d.prepare('INSERT INTO listens (token, listened_at, artist, track, album, url, player) VALUES (?,?,?,?,?,?,?)').run(token, ts, artist, track, album, url, 'test')
const run = (d) => inboxStats((sql, binds) => d.prepare(sql).all(...binds), 'me', NOW)

test('empty token has zero totals and no first listen', () => {
  const s = run(db())
  assert.equal(s.total, 0)
  assert.equal(s.first, null)
  assert.deepEqual(s.recent, [])
})

test('totals, period buckets and top lists', () => {
  const d = db()
  add(d, 'me', NOW - 1 * DAY, 'Daft Punk', 'One More Time', 'Discovery', 'https://open.spotify.com/track/a')
  add(d, 'me', NOW - 1 * DAY + 60, 'Daft Punk', 'One More Time', 'Discovery')
  add(d, 'me', NOW - 20 * DAY, 'Daft Punk', 'Digital Love', 'Discovery')
  add(d, 'me', NOW - 200 * DAY, 'Radiohead', 'Creep', '')
  add(d, 'other', NOW - 1 * DAY, 'Nobody', 'Not mine')
  const s = run(d)
  assert.equal(s.total, 4)
  assert.equal(s.artists, 2)
  assert.equal(s.tracks, 3)
  assert.equal(s.first, NOW - 200 * DAY)
  assert.equal(s.periods['7d'].plays, 2)
  assert.equal(s.periods['30d'].plays, 3)
  assert.equal(s.periods.all.plays, 4)
  assert.deepEqual(s.periods['7d'].artists.map((a) => [a.name, a.plays]), [['Daft Punk', 2]])
  assert.equal(s.periods['7d'].tracks[0].url, 'https://open.spotify.com/track/a')
  assert.deepEqual(s.periods.all.albums.map((a) => [a.name, a.plays]), [['Discovery', 3]])
  assert.equal(s.periods.all.artists[0].name, 'Daft Punk')
})

test('daily counts are UTC days and cover the last year only', () => {
  const d = db()
  add(d, 'me', NOW, 'A', 'T1')
  add(d, 'me', NOW - 400 * DAY, 'A', 'T2')
  const s = run(d)
  const today = new Date(NOW * 1000).toISOString().slice(0, 10)
  assert.equal(s.daily[today], 1)
  assert.equal(Object.keys(s.daily).length, 1)
})

test('recent is newest first and capped', () => {
  const d = db()
  for (let i = 0; i < 60; i++) add(d, 'me', NOW - i * 60, 'A', `T${i}`)
  const s = run(d)
  assert.equal(s.recent.length, 50)
  assert.equal(s.recent[0].name, 'T0')
  assert.equal(s.recent[0].ts, NOW)
})

test('spotify recently-played maps to listen rows with start times', async () => {
  const { spotifyRecentToRows } = await import('../src/lostfm/lostfm-core.js')
  const { rows, newest } = spotifyRecentToRows([
    { played_at: '2026-01-01T10:04:00.000Z', track: { name: 'Song', duration_ms: 180000, artists: [{ name: 'A' }, { name: 'B' }], album: { name: 'Al' }, external_urls: { spotify: 'https://open.spotify.com/track/x' } } },
    { played_at: 'nonsense', track: { name: 'Bad' } },
    { played_at: '2026-01-01T10:10:00.000Z', track: { name: 'Next', external_urls: { spotify: 'javascript:alert(1)' } } },
  ])
  assert.equal(rows.length, 2)
  assert.equal(rows[0].listened_at, Date.parse('2026-01-01T10:01:00Z') / 1000)
  assert.equal(rows[0].artist, 'A, B')
  assert.equal(rows[0].url, 'https://open.spotify.com/track/x')
  assert.equal(rows[1].url, '')
  assert.equal(newest, Date.parse('2026-01-01T10:10:00Z'))
})

// the sealed refresh tokens round-trip through the same AES-GCM code the Worker uses
test('refresh token sealing round-trips and rejects tampering', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../src/lostfm/lostfm.js', import.meta.url), 'utf8')
  const pick = (name) => src.slice(src.indexOf(`async function ${name}(`), src.indexOf('\n}\n', src.indexOf(`async function ${name}(`)) + 3)
  const code = [pick('aesKey'), pick('seal'), pick('open')].join('\n')
  const { seal, open } = new Function('crypto', 'atob', 'btoa', 'TextEncoder', 'TextDecoder', `${code}; return { seal, open }`)(
    globalThis.crypto, atob, btoa, TextEncoder, TextDecoder)
  const key = Buffer.alloc(32, 7).toString('base64')
  const sealed = await seal(key, 'refresh-abc')
  assert.notEqual(sealed, 'refresh-abc')
  assert.equal(await open(key, sealed), 'refresh-abc')
  const bytes = Buffer.from(sealed, 'base64'); bytes[bytes.length - 1] ^= 1
  await assert.rejects(open(key, bytes.toString('base64')))
  await assert.rejects(seal(Buffer.alloc(8).toString('base64'), 'x'), /32 random bytes/)
})

test('now playing from a scrobbler is shaped for the profile page', async () => {
  const { nowPlayingFor } = await import('../src/lostfm/lostfm-core.js')
  const np = nowPlayingFor({ now_playing: JSON.stringify({ track: 'Test', artist: 'A' }), now_playing_at: 100 }, 110, 900)
  assert.equal(np.name, 'Test')
  assert.equal(np.artist, 'A')
  assert.equal(nowPlayingFor({ now_playing: JSON.stringify({ track: 'Old' }), now_playing_at: 0 }, 2000, 900), null)
  assert.equal(nowPlayingFor({ now_playing: null, now_playing_at: 0 }, 110, 900), null)
})
