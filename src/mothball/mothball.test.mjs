import assert from 'node:assert/strict'
import { mothballPath, makeSession, readSession, handleMothball } from './mothball.js'

const NOW = 1_800_000_000_000
const secret = 'client-secret'
const s = await makeSession(secret, 'user_1', NOW)
const ck = (v) => `mb_session=${v}`

assert.equal((await readSession(secret, ck(s), NOW))?.sub, 'user_1', 'valid cookie reads back')
assert.equal(await readSession(secret, ck(s), NOW + 8 * 86400 * 1000), null, 'expired after 7 days')
assert.equal(await readSession('other-secret', ck(s), NOW), null, 'wrong key')
assert.equal(await readSession(secret, ck(s.slice(0, -2) + 'xx'), NOW), null, 'tampered signature')
const sig = s.split('.')[1]
assert.equal(await readSession(secret, ck(Buffer.from(JSON.stringify({ sub: 'admin', exp: 9999999999 })).toString('base64url') + '.' + sig), NOW), null, 'tampered body')
assert.equal(await readSession(secret, 'mb_session=garbage', NOW), null)
assert.equal(await readSession(secret, '', NOW), null)
assert.equal(await readSession('', ck(s), NOW), null, 'no secret configured')

assert.ok(mothballPath('/mothball/all-channels.json') && mothballPath('/mothball/auth/login') && mothballPath('/atetherecords') && mothballPath('/atetherecords/') && mothballPath('/atetherecords/auth/callback'))
assert.ok(!mothballPath('/mothball/') && !mothballPath('/mothball') && !mothballPath('/overview/'), 'the static page itself is not handled here')

const LIST = JSON.stringify(Array.from({ length: 1500 }, (_, i) => ({ n: 'c' + i })))
const kv = (v) => ({ get: async (k, t) => (k === 'all-channels' && t === 'text' ? v : null) })
const env = { ATETHERECORDS_OAUTH_CLIENT_ID: 'cid', ATETHERECORDS_OAUTH_CLIENT_SECRET: secret, MOTHBALL: kv(LIST) }
const call = (path, e, headers = {}, method = 'GET') => handleMothball(new Request('https://vs.izie.top' + path, { method, headers }), e, new URL('https://vs.izie.top' + path))

// the list
let r = await call('/mothball/all-channels.json', env)
assert.equal(r.status, 401); assert.equal((await r.json()).login, '/mothball/auth/login')
r = await call('/mothball/all-channels.json', env, { Cookie: ck(await makeSession(secret, 'u', Date.now())) })
assert.equal(r.status, 200); const list = await r.json(); assert.ok(Array.isArray(list) && list.length === 1500, 'signed in gets the list from KV')
r = await call('/mothball/all-channels.json', { ...env, MOTHBALL: kv(null) }, { Cookie: ck(await makeSession(secret, 'u', Date.now())) })
assert.equal(r.status, 503, 'signed in but nothing loaded')
r = await call('/mothball/all-channels.json', { ...env, MOTHBALL: undefined }, { Cookie: ck(await makeSession(secret, 'u', Date.now())) })
assert.equal(r.status, 503, 'no binding at all')
assert.equal(r.headers.get('cache-control'), 'private, no-store')
r = await call('/mothball/all-channels.json', {}, { Cookie: ck(s) })
assert.equal(r.status, 401, 'no secrets set: still locked, never open')
r = await call('/mothball/all-channels.json', env, {}, 'POST'); assert.equal(r.status, 405)

// the old path redirects (not the callback)
r = await call('/atetherecords', env); assert.equal(r.status, 301); assert.equal(r.headers.get('Location'), 'https://vs.izie.top/mothball/')
r = await call('/atetherecords/?q=boba', env); assert.equal(r.headers.get('Location'), 'https://vs.izie.top/mothball/?q=boba', 'keeps the query')
r = await call('/atetherecords/auth/login', env); assert.equal(r.headers.get('Location'), 'https://vs.izie.top/mothball/auth/login')
r = await call('/atetherecords/all-channels.json', env); assert.equal(r.headers.get('Location'), 'https://vs.izie.top/mothball/all-channels.json')
r = await call('/atetherecords/anything', {}); assert.equal(r.status, 301, 'redirects even with nothing configured')

// login
r = await call('/mothball/auth/login', env)
assert.equal(r.status, 302); const loc = new URL(r.headers.get('Location'))
assert.equal(loc.origin + loc.pathname, 'https://auth.hackclub.com/oauth/authorize'); assert.equal(loc.searchParams.get('redirect_uri'), 'https://vs.izie.top/mothball/auth/callback')
assert.match(r.headers.get('Set-Cookie'), /mb_state=.+Path=\/;.+HttpOnly.+Secure/)
r = await call('/mothball/auth/login', { ...env, ATETHERECORDS_OAUTH_REDIRECT: 'https://vs.izie.top/atetherecords/auth/callback' })
assert.equal(new URL(r.headers.get('Location')).searchParams.get('redirect_uri'), 'https://vs.izie.top/atetherecords/auth/callback', 'redirect uri can be overridden')
r = await call('/mothball/auth/login', {}); assert.equal(r.status, 503, 'login not configured')
for (const cb of ['/mothball/auth/callback', '/atetherecords/auth/callback']) {
  r = await call(cb + '?code=c&state=a', env, { Cookie: 'mb_state=b' }); assert.equal(r.status, 400, cb + ' state mismatch')
}
r = await call('/mothball/auth/logout', env); assert.match(r.headers.get('Set-Cookie'), /Max-Age=0/)

// full callback with a fake HCA, on both callback paths
const realFetch = globalThis.fetch; let tokenBody
globalThis.fetch = async (u, init) => { if (String(u).endsWith('/oauth/token')) { tokenBody = init.body; return Response.json({ access_token: 'at' }) } return Response.json({ sub: 'ident!abc' }) }
for (const cb of ['/mothball/auth/callback', '/atetherecords/auth/callback']) {
  r = await call(cb + '?code=c&state=zz', env, { Cookie: 'mb_state=zz' })
  assert.equal(r.status, 302, cb); assert.equal(r.headers.get('Location'), 'https://vs.izie.top/mothball/')
  assert.equal(tokenBody.get('redirect_uri'), 'https://vs.izie.top/mothball/auth/callback', 'token exchange reuses the same redirect uri')
  const sess = r.headers.getSetCookie().find((c) => c.startsWith('mb_session=')).split(';')[0].slice('mb_session='.length)
  assert.equal((await readSession(secret, ck(sess), Date.now()))?.sub, 'ident!abc', cb + ' sets a working session')
}
globalThis.fetch = realFetch
console.log('mothball: all passed')
