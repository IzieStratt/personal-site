// Sign in with Hack Club (auth.hackclub.com) on account.izie.top: make an account with it, or add it to one you have.
// Off until the secrets HCA_CLIENT_ID and HCA_CLIENT_SECRET are set (redirect URI: see HCA_REDIRECT).
// Only the Hack Club id, Slack ID and verification status are asked for: no legal name, email or birthday.
export const HCA_REDIRECT = 'https://account.izie.top/api/hca/callback'
export const HCA_SCOPES = 'openid slack_id verification_status'
const BASE = 'https://auth.hackclub.com'
// __Host- cookies: only this host can set them, so another *.izie.top page can't plant a sign-in
export const STATE_COOKIE = '__Host-izie_hca'
export const PENDING_COOKIE = '__Host-izie_hca_new'

export const hcaEnabled = (env) => !!(env.HCA_CLIENT_ID && env.HCA_CLIENT_SECRET)

export const hcaCookie = (name, value, maxAge) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`

export const getCookie = (request, name) =>
  (request.headers.get('cookie') || '').split(/;\s*/).find((x) => x.startsWith(`${name}=`))?.slice(name.length + 1) || null

export function authorizeUrl(env, state, again = false) {
  const q = new URLSearchParams({ client_id: env.HCA_CLIENT_ID, redirect_uri: HCA_REDIRECT, response_type: 'code', scope: HCA_SCOPES, state })
  if (again) q.set('prompt', 'login') // confirming a risky action: make them sign in again
  return `${BASE}/oauth/authorize?${q}`
}

// trades the code for who they are. server to server over TLS, so userinfo can be trusted as it comes back
export async function hcaIdentity(env, code) {
  const res = await fetch(`${BASE}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.HCA_CLIENT_ID, client_secret: env.HCA_CLIENT_SECRET, redirect_uri: HCA_REDIRECT, code, grant_type: 'authorization_code' }),
  })
  const token = await res.json().catch(() => ({}))
  if (!res.ok || !token.access_token) throw new Error('hack club sign-in failed')
  const who = await fetch(`${BASE}/oauth/userinfo`, { headers: { authorization: `Bearer ${token.access_token}` } })
  const info = await who.json().catch(() => ({}))
  if (!who.ok || !info.sub) throw new Error('hack club sign-in failed')
  return {
    sub: String(info.sub),
    slackId: info.slack_id ? String(info.slack_id) : null,
    idVerified: info.verification_status === 'verified',
  }
}

// what the link is called on the account page. "ID verified" is also what isVerified() looks for
export const hcaLabel = (who) => (who.idVerified ? 'ID verified' : 'hack club account')
