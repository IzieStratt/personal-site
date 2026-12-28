// node --test src/account/hca.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { handleAccount, isVerified, ACCOUNT_ORIGIN } from './account.js'

// just enough of D1 on top of node:sqlite
function d1() {
  const db = new DatabaseSync(':memory:')
  const sql = (f) => readFileSync(new URL(f, import.meta.url), 'utf8')
  db.exec(sql('../../blog/schema.sql'))
  db.exec(sql('./schema.sql'))
  for (const f of ['comments', 'admin', 'v3', 'notices', 'notice-sender', 'domain-method']) {
    try { db.exec(sql(`./migrate-${f}.sql`)) } catch (e) { if (!/duplicate column|already exists/.test(e.message)) throw e }
  }
  const prepare = (q) => {
    let args = []
    const s = {
      bind: (...a) => ((args = a), s),
      async run() { const r = db.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } } },
      async first(col) { const row = db.prepare(q).get(...args); return row ? (col ? row[col] : row) : null },
      async all() { return { results: db.prepare(q).all(...args) } },
    }
    return s
  }
  return { db, prepare, async batch(list) { db.exec('BEGIN'); try { for (const s of list) await s.run(); db.exec('COMMIT') } catch (e) { db.exec('ROLLBACK'); throw e } } }
}

let who = { sub: 'ident!a', slack_id: 'U123', verification_status: 'needs_submission' }
globalThis.fetch = async (url) => Response.json(String(url).endsWith('/oauth/token') ? { access_token: 't' } : who)

function browser(env) {
  const jar = {}
  const call = async (method, path, body) => {
    const url = new URL(`/api/${path}`, ACCOUNT_ORIGIN)
    const headers = { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') }
    if (method !== 'GET') Object.assign(headers, { origin: ACCOUNT_ORIGIN, 'x-izie': '1' })
    const res = await handleAccount(new Request(url, { method, headers, body: body && JSON.stringify(body) }), env, url)
    for (const c of res.headers.getSetCookie()) {
      const [k, v] = c.split(';')[0].split('=')
      if (v) jar[k] = v; else delete jar[k]
    }
    return { status: res.status, location: res.headers.get('location'), data: await res.json().catch(() => null) }
  }
  const trip = async (intent, extra = {}) => {
    const start = await call('POST', 'hca/start', { intent, ...extra })
    if (start.status !== 200) return start
    const state = new URL(start.data.url).searchParams.get('state')
    return call('GET', `hca/callback?code=c&state=${state}`)
  }
  return { jar, call, trip }
}
const setup = () => ({ COMMENTS: d1(), HCA_CLIENT_ID: 'id', HCA_CLIENT_SECRET: 'secret' })
const me = async (b) => (await b.call('GET', 'me')).data.account

test('make an account with hack club, sign back in, counts as verified', async () => {
  const env = setup(), b = browser(env)
  assert.equal((await b.trip('login')).location, `${ACCOUNT_ORIGIN}/?hca=new`)
  assert.equal((await b.call('POST', 'hca/signup', { handle: 'izie' })).status, 400) // reserved
  assert.equal((await b.call('POST', 'hca/signup', { handle: 'sam' })).status, 200)
  const a = await me(b)
  assert.deepEqual([a.handle, a.verified, a.hcaVerified, a.passkeys.length], ['sam', true, true, 0])
  assert.equal(await isVerified(env, env.COMMENTS.db.prepare('SELECT * FROM accounts').get()), true)
  const later = browser(env)
  assert.equal((await later.trip('login', { next: 'https://blog.izie.top/post/x/' })).location, 'https://blog.izie.top/post/x/')
  assert.equal((await me(later)).handle, 'sam')
  const evil = browser(env)
  assert.equal((await evil.trip('login', { next: 'https://evil.example/' })).location, `${ACCOUNT_ORIGIN}/`)
  // the only way in can't be unlinked
  assert.match((await b.call('DELETE', `links/hca/${encodeURIComponent('ident!a')}`)).data.error, /only way in/)
})

test('a bare hack club account does not count as verified', async () => {
  who = { sub: 'ident!bare', verification_status: 'needs_submission' }
  const env = setup(), b = browser(env)
  await b.trip('login')
  await b.call('POST', 'hca/signup', { handle: 'bare' })
  assert.equal((await me(b)).verified, false)
  who = { sub: 'ident!a', slack_id: 'U123' }
})

test('link to a current account; one hack club account per izie account', async () => {
  const env = setup()
  const make = async (id, handle) => {
    env.COMMENTS.db.prepare("INSERT INTO accounts (id, handle, display_name, created) VALUES (?, ?, ?, '2026-01-01')").run(id, handle, handle)
    const b = browser(env), token = `tok-${id}`
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))].map((x) => x.toString(16).padStart(2, '0')).join('')
    env.COMMENTS.db.prepare('INSERT INTO account_sessions (token_hash, account_id, expires, auth_at) VALUES (?, ?, ?, ?)').run(hash, id, Date.now() + 1e6, Date.now())
    b.jar['__Secure-izie_account'] = token
    return b
  }
  const one = await make('1', 'one'), two = await make('2', 'two')
  assert.equal((await one.trip('link')).location, `${ACCOUNT_ORIGIN}/?hca=linked`)
  assert.equal((await me(one)).links[0].service, 'hca')
  assert.equal((await two.trip('link')).location, `${ACCOUNT_ORIGIN}/?hca=taken`)
  assert.equal((await browser(env).trip('link')).status, 401)
  // a stale session has to confirm with its passkey before adding a new way in
  env.COMMENTS.db.prepare('UPDATE account_sessions SET auth_at = 0').run()
  assert.equal((await two.trip('link')).data.reauth, true)
})

test('the izie admin account never signs in through hack club', async () => {
  const env = setup()
  env.COMMENTS.db.exec("INSERT INTO accounts (id, handle, display_name, created) VALUES ('z','izie','izie','2026-01-01'); INSERT INTO account_links VALUES ('hca','ident!a','z','x','U123','2026-01-01')")
  const b = browser(env)
  assert.equal((await b.trip('login')).location, `${ACCOUNT_ORIGIN}/?hca=passkey`)
  assert.equal(await me(b), null)
})

test('a callback without this browser\'s state cookie does nothing', async () => {
  const env = setup(), attacker = browser(env), victim = browser(env)
  const { data } = await attacker.call('POST', 'hca/start', { intent: 'login' })
  const state = new URL(data.url).searchParams.get('state')
  assert.equal((await victim.call('GET', `hca/callback?code=c&state=${state}`)).location, `${ACCOUNT_ORIGIN}/?hca=expired`)
})

test("falls back to vibetime's app, never mixing id and secret", async () => {
  const b = browser({ COMMENTS: d1(), VIBETIME_OAUTH_CLIENT_ID: 'vt', VIBETIME_OAUTH_CLIENT_SECRET: 's' })
  assert.equal(new URL((await b.call('POST', 'hca/start', { intent: 'login' })).data.url).searchParams.get('client_id'), 'vt')
  const half = browser({ COMMENTS: d1(), HCA_CLIENT_ID: 'own', VIBETIME_OAUTH_CLIENT_SECRET: 's' })
  assert.equal((await half.call('GET', 'me')).data.hca, false)
})

test('off until the secrets are set', async () => {
  const b = browser({ COMMENTS: d1() })
  assert.equal((await b.call('GET', 'me')).data.hca, false)
  assert.equal((await b.call('POST', 'hca/start', { intent: 'login' })).status, 503)
})
