// node --test scripts/test_lostfm_public_history.mjs
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier !== 'cloudflare:workers') return nextResolve(specifier, context)
  return { shortCircuit: true, url: 'data:text/javascript,export class DurableObject {}' }
} })
const { LostfmStore, handleLostfm } = await import('../src/lostfm/lostfm.js')
hooks.deregister()

const hash = 'a'.repeat(64)
const another = 'b'.repeat(64)
const base = 'https://vs.izie.top/lostfm/1/user/'
const now = 1800000000
const special = {
  listened_at: now - 1,
  artist: 'Tyler, The Creator, Guest', artist_names: ['Tyler, The Creator', 'Guest'],
  track: 'Song', album: 'Album', player: 'private-player', url: 'https://open.spotify.com/track/abcd1234',
}

function fixture(legacy = false) {
  const db = new DatabaseSync(':memory:')
  if (legacy) {
    db.exec(`CREATE TABLE listens (id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT NOT NULL, listened_at INTEGER NOT NULL,
      artist TEXT NOT NULL, track TEXT NOT NULL, album TEXT, url TEXT, player TEXT, UNIQUE(token, listened_at, track));
      INSERT INTO listens (token, listened_at, artist, track) VALUES ('${hash}', ${now - 2}, 'Legacy, Artist', 'Legacy song')`)
  }
  const store = new LostfmStore({ storage: { sql: { exec(sql, ...binds) {
    if (sql.includes('CREATE TABLE IF NOT EXISTS kv') || sql.startsWith('ALTER TABLE')) return db.exec(sql)
    const stmt = db.prepare(sql)
    if (/^(SELECT|PRAGMA)/.test(sql) || sql.endsWith('RETURNING id')) {
      const rows = stmt.all(...binds)
      return { toArray: () => rows, one: () => rows[0] }
    }
    return { rowsWritten: stmt.run(...binds).changes }
  } } } }, {})
  const env = {
    LOSTFM_IZIE_HISTORY_ACCOUNT: hash, LOSTFM_IZIE_HISTORY_PUBLIC: 'true',
    LOSTFM_STORE: { get: () => store, idFromName: () => 'main' },
  }
  const request = (path = 'izie/listens', init) => {
    const url = new URL(base + path)
    return handleLostfm(new Request(url, init), env, url)
  }
  const get = async (...args) => (await request(...args)).json()
  store.createToken(hash)
  store.createToken(another)
  return { db, store, env, get, request }
}

test('publishes nothing without explicit opt-in; anonymous callers cannot select another account', async () => {
  const { env, store, request, get } = fixture()
  store.submit(hash, { type: 'single', listens: [special] }, now)
  store.submit(another, { type: 'single', listens: [{ ...special, track: 'Private' }] }, now)
  assert.equal((await request('another/listens')).status, 404)
  assert.equal((await request('izie/listens?token=' + another)).status, 200)
  assert.equal((await get('izie/listens?user=another')).payload.listens[0].track_metadata.track_name, 'Song')
  delete env.LOSTFM_IZIE_HISTORY_PUBLIC
  assert.equal((await request()).status, 404)
  assert.equal((await request('izie/listen-count')).status, 404)
  env.LOSTFM_IZIE_HISTORY_PUBLIC = 'true'
  env.LOSTFM_IZIE_HISTORY_ACCOUNT = 'invalid'
  assert.equal((await request()).status, 404)
  env.LOSTFM_IZIE_HISTORY_ACCOUNT = hash
  store.deleteToken(hash)
  assert.equal((await request()).status, 404)
  assert.equal((await request('izie/listen-count')).status, 404)
})

test('shape, anonymous CORS, method, count, legacy migration and no private fields', async () => {
  const { db, store, get, request } = fixture(true)
  store.submit(hash, { type: 'single', listens: [special] }, now)
  // The legacy fixture was inserted before the token row was created.
  db.prepare('UPDATE tokens SET count = 2 WHERE hash = ?').run(hash)
  const response = await request('izie/listens?count=3', { headers: { origin: 'https://compare.example' } })
  assert.equal(response.headers.get('access-control-allow-origin'), '*')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual((await response.json()).payload, {
    user_id: 'izie', count: 2, next_cursor: null,
    listens: [
      { listened_at: now - 1, track_metadata: {
        artist_name: 'Tyler, The Creator, Guest', track_name: 'Song', release_name: 'Album',
        additional_info: { artist_names: ['Tyler, The Creator', 'Guest'], spotify_id: 'https://open.spotify.com/track/abcd1234' },
      } },
      { listened_at: now - 2, track_metadata: { artist_name: 'Legacy, Artist', track_name: 'Legacy song' } },
    ],
  })
  assert.deepEqual(await get('izie/listen-count'), { payload: { count: 2 } })
  assert.equal((await request('izie/listens', { method: 'POST' })).status, 405)
})

test('1000 limit, newest first, strict max_ts and no dropped same-second listens with cursor', async () => {
  const { store, get } = fixture()
  const list = Array.from({ length: 1002 }, (_, i) => ({
    ...special, listened_at: now - Math.floor(i / 3), track: `Track ${i}`,
  }))
  store.submit(hash, { type: 'import', listens: list.slice(0, 1000) }, now)
  store.submit(hash, { type: 'import', listens: list.slice(1000) }, now)
  const first = (await get('izie/listens?count=1200')).payload
  assert.equal(first.count, 1000)
  assert.equal(first.listens[0].listened_at, now)
  const second = (await get(`izie/listens?count=1000&cursor=${first.next_cursor}`)).payload
  assert.equal(second.count, 2)
  assert.equal(second.listens[0].listened_at, first.listens.at(-1).listened_at)
  assert.equal(new Set([...first.listens, ...second.listens].map(l => l.track_metadata.track_name)).size, 1002)
  assert.equal(second.next_cursor, null)
  assert.equal((await get(`izie/listens?max_ts=${now}`)).payload.listens[0].listened_at, now - 1)
  assert.deepEqual((await get('izie/listens?max_ts=0')).payload.listens, [])
})

test('invalid paging returns 400 and submit-listens stores original artist names', async () => {
  const { db, env, request, get } = fixture()
  for (const query of ['count=-1', 'max_ts=1.3', 'count=2e3', 'count=0', 'cursor=1.1&max_ts=2', 'cursor=1.0']) {
    assert.equal((await request(`izie/listens?${query}`)).status, 400, query)
  }
  const token = 'lfm_test123456'
  const h = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex')
  db.prepare('UPDATE tokens SET hash = ? WHERE hash = ?').run(h, hash)
  env.LOSTFM_IZIE_HISTORY_ACCOUNT = h
  const url = new URL('https://vs.izie.top/lostfm/1/submit-listens')
  const body = { listen_type: 'single', payload: [{ listened_at: now, track_metadata: {
    artist_name: 'Tyler, The Creator, Guest', track_name: 'Song',
    additional_info: { artist_names: ['Tyler, The Creator', ' Guest '], spotify_id: 'https://open.spotify.com/track/aA9' },
  } }] }
  const submit = () => handleLostfm(new Request(url, { method: 'POST', headers: { authorization: `Token ${token}` }, body: JSON.stringify(body) }), env, url)
  assert.equal((await submit()).status, 200)
  assert.equal((await submit()).status, 200)
  assert.deepEqual(await get('izie/listen-count'), { payload: { count: 1 } })
  assert.deepEqual((await get()).payload.listens[0].track_metadata.additional_info, {
    artist_names: ['Tyler, The Creator', 'Guest'], spotify_id: 'https://open.spotify.com/track/aA9',
  })
})

test('the inbox hands separate artist names back to the scrobbler, only when a play has them', () => {
  const { store } = fixture()
  store.submit(hash, { type: 'import', listens: [{ ...special, listened_at: now - 3, track: 'With' }, { ...special, listened_at: now - 2, track: 'Without', artist_names: undefined }] }, now)
  const listens = store.inbox(hash, 0, now).listens
  assert.deepEqual(listens.find((l) => l.track === 'With').artist_names, ['Tyler, The Creator', 'Guest'])
  assert.ok(!('artist_names' in listens.find((l) => l.track === 'Without')))
})

test('deleting a token removes its Spotify link, and the sync purges links already orphaned', async () => {
  const { db, store } = fixture()
  const linked = () => db.prepare('SELECT token FROM spotify_sources').all().map((r) => r.token)
  store.linkSpotify(hash, false, 'sealed', now)
  store.deleteToken(hash)
  assert.deepEqual(linked(), [])
  // a link orphaned by the old deleteToken, with a play it collected afterwards
  db.exec(`INSERT INTO spotify_sources (token, refresh, status) VALUES ('${hash}', 'sealed', 'ok')`)
  db.exec(`INSERT INTO listens (token, listened_at, artist, track) VALUES ('${hash}', ${now}, 'A', 'B')`)
  store.submit(another, { type: 'single', listens: [special] }, now)
  assert.equal(await store.syncSpotifyDue(now), 0)
  assert.deepEqual(linked(), [])
  assert.deepEqual(db.prepare('SELECT token FROM listens').all().map((r) => r.token), [another])
})
