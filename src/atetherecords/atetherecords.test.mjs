import assert from 'node:assert/strict'
import { atetherecordsPath, makeSession, readSession, handleAtetherecords } from './atetherecords.js'

const NOW = 1_800_000_000_000
const secret = 'client-secret'
const s = await makeSession(secret, 'user_1', NOW)
const ck = (v) => `atr_session=${v}`

assert.equal((await readSession(secret, ck(s), NOW))?.sub, 'user_1', 'valid cookie reads back')
assert.equal(await readSession(secret, ck(s), NOW + 8 * 86400 * 1000), null, 'expired after 7 days')
assert.equal(await readSession('other-secret', ck(s), NOW), null, 'wrong key')
assert.equal(await readSession(secret, ck(s.slice(0, -2) + 'xx'), NOW), null, 'tampered signature')
const [body, sig] = s.split('.')
assert.equal(await readSession(secret, ck(Buffer.from(JSON.stringify({ sub: 'admin', exp: 9999999999 })).toString('base64url') + '.' + sig), NOW), null, 'tampered body')
assert.equal(await readSession(secret, 'atr_session=garbage', NOW), null)
assert.equal(await readSession(secret, '', NOW), null)
assert.equal(await readSession('', ck(s), NOW), null, 'no secret configured')

assert.ok(atetherecordsPath('/atetherecords/all-channels.json') && atetherecordsPath('/atetherecords/auth/login'))
assert.ok(!atetherecordsPath('/atetherecords/') && !atetherecordsPath('/atetherecords') && !atetherecordsPath('/overview/'))

const env = { ATETHERECORDS_OAUTH_CLIENT_ID: 'cid', ATETHERECORDS_OAUTH_CLIENT_SECRET: secret }
const call = (path, e, headers = {}, method = 'GET') => handleAtetherecords(new Request('https://vs.izie.top' + path, { method, headers }), e, new URL('https://vs.izie.top' + path))

let r = await call('/atetherecords/all-channels.json', env)
assert.equal(r.status, 401); assert.equal((await r.json()).login, '/atetherecords/auth/login')
r = await call('/atetherecords/all-channels.json', env, { Cookie: ck(await makeSession(secret, 'u', Date.now())) })
assert.equal(r.status, 200); const list = await r.json(); assert.ok(Array.isArray(list) && list.length > 1000, 'signed in gets the list')
assert.equal(r.headers.get('cache-control'), 'private, no-store')
r = await call('/atetherecords/all-channels.json', {}, { Cookie: ck(s) })
assert.equal(r.status, 401, 'no secrets set: still locked, never open')

r = await call('/atetherecords/auth/login', env)
assert.equal(r.status, 302); const loc = new URL(r.headers.get('Location'))
assert.equal(loc.origin + loc.pathname, 'https://auth.hackclub.com/oauth/authorize'); assert.equal(loc.searchParams.get('redirect_uri'), 'https://vs.izie.top/atetherecords/auth/callback')
assert.match(r.headers.get('Set-Cookie'), /atr_state=.+HttpOnly.+Secure/)
r = await call('/atetherecords/auth/login', {}); assert.equal(r.status, 503, 'login not configured')
r = await call('/atetherecords/auth/callback?code=c&state=a', env, { Cookie: 'atr_state=b' }); assert.equal(r.status, 400, 'state mismatch')
r = await call('/atetherecords/all-channels.json', env, {}, 'POST'); assert.equal(r.status, 405)
r = await call('/atetherecords/auth/logout', env); assert.match(r.headers.get('Set-Cookie'), /Max-Age=0/)

// full callback with a fake HCA
const realFetch = globalThis.fetch
globalThis.fetch = async (u) => String(u).endsWith('/oauth/token') ? Response.json({ access_token: 'at' }) : Response.json({ sub: 'ident!abc' })
r = await call('/atetherecords/auth/callback?code=c&state=zz', env, { Cookie: 'atr_state=zz' })
globalThis.fetch = realFetch
assert.equal(r.status, 302); assert.equal(r.headers.get('Location'), 'https://vs.izie.top/atetherecords/')
const cookies = r.headers.getSetCookie(); const sess = cookies.find((c) => c.startsWith('atr_session=')).split(';')[0].slice('atr_session='.length)
assert.equal((await readSession(secret, ck(sess), Date.now()))?.sub, 'ident!abc', 'callback sets a working session')
console.log('atetherecords: all passed')
