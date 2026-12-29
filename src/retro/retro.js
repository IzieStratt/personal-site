// retro.izie.top: a self-hosted build of ingoau/modern (a web client for Retro), for izie only.
// The gate is the izie account session (account.izie.top). The app itself talks straight to Retro.
import { currentAccount, isIzie } from '../account/account.js'
import { getCookie } from '../account/hca.js'
import { hex, randomB64u, sha256 } from '../blog/blog-passkeys.js'

const PASS_COOKIE = '__Host-izie_retro_pass'
// One-time pass so izie's agent can open the app without her passkey. Redeemable once, dies at PASS_EXPIRES,
// and only opens retro.izie.top (no account session). Delete this block once it has expired.
const PASS_HASH = '1dea670f189f185059ce097149e274f00e5461fea9f963d8fe0885563eae5560'
const PASS_EXPIRES = Date.parse('2026-12-29T08:00:00Z')

const enc = new TextEncoder()
const digest = async (s) => hex(await sha256(enc.encode(s)))
const headers = (extra = {}) => ({ 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', ...extra })
const notFound = () => new Response('Not Found', { status: 404, headers: headers() })

// the built files sit in the public assets folder, so no other route may hand them out
export function isRetroFilePath(pathname) {
  let p = pathname
  try { p = decodeURIComponent(p) } catch {}
  return /(__subdomains|\.\.).*retro/i.test(p)
}

async function redeemPass(env, token) {
  if (Date.now() >= PASS_EXPIRES || (await digest(token)) !== PASS_HASH) return null
  const session = randomB64u(32)
  await env.COMMENTS.prepare('CREATE TABLE IF NOT EXISTS retro_pass (pass_hash TEXT PRIMARY KEY, session_hash TEXT NOT NULL)').run()
  const res = await env.COMMENTS.prepare('INSERT OR IGNORE INTO retro_pass (pass_hash, session_hash) VALUES (?, ?)').bind(PASS_HASH, await digest(session)).run()
  return res.meta.changes === 1 ? session : null // someone already used it
}

async function hasPass(request, env) {
  const session = getCookie(request, PASS_COOKIE)
  if (!session || Date.now() >= PASS_EXPIRES) return false
  try {
    return !!(await env.COMMENTS.prepare('SELECT 1 AS ok FROM retro_pass WHERE pass_hash = ? AND session_hash = ?').bind(PASS_HASH, await digest(session)).first())
  } catch {
    return false // nobody has redeemed the pass yet
  }
}

export async function handleRetro(request, env, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method Not Allowed', { status: 405, headers: headers({ allow: 'GET, HEAD' }) })

  if (url.pathname === '/_pass') {
    const session = await redeemPass(env, url.searchParams.get('t') || '')
    if (!session) return notFound()
    const maxAge = Math.floor((PASS_EXPIRES - Date.now()) / 1000)
    return new Response(null, { status: 302, headers: headers({ location: '/', 'set-cookie': `${PASS_COOKIE}=${session}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}` }) })
  }

  const account = await currentAccount(request, env)
  const navigating = (request.headers.get('accept') || '').includes('text/html')
  if (!isIzie(account) && !(await hasPass(request, env))) {
    if (account || !navigating) return notFound()
    return new Response(null, { status: 302, headers: headers({ location: `https://account.izie.top/?next=${encodeURIComponent(url.href)}` }) })
  }

  const isFile = url.pathname.startsWith('/assets/')
  // every other path is an app route, so it gets the app shell
  const res = await env.ASSETS.fetch(new Request(new URL(`/__subdomains/retro${isFile ? url.pathname : '/'}`, url), { method: request.method }))
  if (res.status !== 200) return notFound()
  return new Response(res.body, { status: 200, headers: headers({ 'content-type': res.headers.get('content-type') || 'application/octet-stream', ...(isFile ? { 'cache-control': 'private, max-age=3600' } : {}) }) })
}
