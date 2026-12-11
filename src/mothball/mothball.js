// vs.izie.top/mothball: the index page itself is public static, but the full channel list (~14k public channel
// names, used by its search) is only served to someone signed in with Hack Club Auth.
// The list lives in Workers KV (binding MOTHBALL, key all-channels), not in git and not in website/public, so it can't be fetched as a plain asset
// and a fresh checkout builds without it. Load it with:  wrangler kv key put --binding MOTHBALL all-channels --path <file> --remote
//   GET /mothball/all-channels.json   the list, or 401 {login} without a valid session cookie
//   GET /mothball/auth/login          start HCA login (OIDC)
//   GET /mothball/auth/logout
//   GET /mothball/auth/callback       finish login, set a signed 7 day cookie, back to /mothball/ (also answers at
//                                     /atetherecords/auth/callback in case that is still the registered redirect URI)
//   GET /atetherecords/*              301 to the same path under /mothball (the page used to live there)
// Secrets: ATETHERECORDS_OAUTH_CLIENT_ID, ATETHERECORDS_OAUTH_CLIENT_SECRET (names kept from before the rename).
// Optional: ATETHERECORDS_OAUTH_BASE (default https://auth.hackclub.com), ATETHERECORDS_OAUTH_REDIRECT (default https://vs.izie.top/mothball/auth/callback).
// The session cookie is HMAC-signed with a key derived from the client secret, so there is no state to store.
const BASE = 'https://vs.izie.top/mothball'
const CALLBACK = `${BASE}/auth/callback` // must match a redirect URI registered on the HCA app; override with ATETHERECORDS_OAUTH_REDIRECT
const SESSION_SECONDS = 7 * 86400
const enc = new TextEncoder()

export const mothballPath = (p) => p === '/mothball/all-channels.json' || p.startsWith('/mothball/auth/') || p === '/atetherecords' || p.startsWith('/atetherecords/')

const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))

async function hmacKey(secret) {
  const seed = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const derived = await crypto.subtle.sign('HMAC', seed, enc.encode('mothball-session-v1'))
  return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}
export async function makeSession(secret, sub, now = Date.now()) {
  const body = b64(enc.encode(JSON.stringify({ sub, exp: Math.floor(now / 1000) + SESSION_SECONDS })))
  return `${body}.${b64(await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(body)))}`
}
export async function readSession(secret, cookieHeader, now = Date.now()) {
  const m = (cookieHeader || '').match(/(?:^|;\s*)mb_session=([^;]+)/)
  if (!m || !secret) return null
  const [body, sig] = m[1].split('.')
  if (!body || !sig) return null
  try {
    if (!(await crypto.subtle.verify('HMAC', await hmacKey(secret), unb64(sig), enc.encode(body)))) return null
    const s = JSON.parse(new TextDecoder().decode(unb64(body)))
    return s.exp > now / 1000 && s.sub ? s : null
  } catch { return null }
}

const json = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store', ...headers } })
const cookie = (name, value, path, maxAge) => `${name}=${value}; Path=${path}; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`

function cfg(env) {
  const { ATETHERECORDS_OAUTH_CLIENT_ID: id, ATETHERECORDS_OAUTH_CLIENT_SECRET: secret, ATETHERECORDS_OAUTH_BASE: base = 'https://auth.hackclub.com', ATETHERECORDS_OAUTH_REDIRECT: redirect = CALLBACK } = env
  return id && secret ? { id, secret, authorize: `${base}/oauth/authorize`, token: `${base}/oauth/token`, userinfo: `${base}/oauth/userinfo`, redirect } : null
}

export async function handleMothball(request, env, url) {
  const o = cfg(env), p = url.pathname
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method not allowed' }, 405)

  // the page used to live at /atetherecords: old links keep working (except the callback, which is the registered redirect URI)
  if ((p === '/atetherecords' || p.startsWith('/atetherecords/')) && p !== '/atetherecords/auth/callback') {
    const rest = p.slice('/atetherecords'.length)
    return new Response(null, { status: 301, headers: { Location: `${BASE}${rest || '/'}${url.search}` } })
  }

  if (p === '/mothball/all-channels.json') {
    const s = o && (await readSession(o.secret, request.headers.get('Cookie')))
    if (!s) return json({ error: 'sign in with hack club to search every channel', login: '/mothball/auth/login' }, 401)
    const list = await env.MOTHBALL?.get('all-channels', 'text')
    if (!list) return json({ error: 'the channel list is not loaded yet' }, 503)
    return new Response(list, { headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' } })
  }
  if (!o) return json({ error: 'login is not set up yet' }, 503)

  if (p === '/mothball/auth/login') {
    const state = b64(crypto.getRandomValues(new Uint8Array(18)))
    const q = new URLSearchParams({ response_type: 'code', client_id: o.id, redirect_uri: o.redirect, scope: 'openid', state })
    // the state cookie is Path=/ so it reaches the callback on either path
    return new Response(null, { status: 302, headers: { Location: `${o.authorize}?${q}`, 'Set-Cookie': cookie('mb_state', state, '/', 600) } })
  }
  if (p === '/mothball/auth/callback' || p === '/atetherecords/auth/callback') {
    const st = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)mb_state=([^;]+)/)
    const code = url.searchParams.get('code')
    if (!st || st[1] !== url.searchParams.get('state')) return json({ error: 'bad state, try signing in again' }, 400)
    if (!code) return json({ error: 'missing code' }, 400)
    const tr = await fetch(o.token, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: o.redirect, client_id: o.id, client_secret: o.secret }) })
    const tok = tr.ok && (await tr.json())
    if (!tok?.access_token) return json({ error: 'hack club login failed' }, 502)
    const ur = await fetch(o.userinfo, { headers: { Authorization: `Bearer ${tok.access_token}` } })
    const info = ur.ok && (await ur.json())
    if (!info?.sub) return json({ error: 'hack club login failed' }, 502)
    const h = new Headers({ Location: `${BASE}/` })
    h.append('Set-Cookie', cookie('mb_session', await makeSession(o.secret, info.sub), '/mothball', SESSION_SECONDS))
    h.append('Set-Cookie', cookie('mb_state', '', '/', 0))
    return new Response(null, { status: 302, headers: h })
  }
  if (p === '/mothball/auth/logout') {
    return new Response(null, { status: 302, headers: { Location: `${BASE}/`, 'Set-Cookie': cookie('mb_session', '', '/mothball', 0) } })
  }
  return json({ error: 'not found' }, 404)
}
