// A small X reader for the blog archive. No login and no third-party service: it calls the two public
// endpoints that X's embeds use, the same ones yt-dlp reads for single posts.
//   - cdn.syndication.twimg.com/tweet-result: one post, with the token yt-dlp computes
//   - syndication.twitter.com/srv/timeline-profile/screen-name/<handle>: a profile's latest posts,
//     inside the page's __NEXT_DATA__ json
// Both are unofficial and can change. Failures throw, and the archive retries on the next build.

const TIMEOUT = 20000
const X_HOSTS = new Set(['x.com', 'twitter.com', 'mobile.x.com', 'mobile.twitter.com'])
const X_STATUS = /^\/(?:i\/web|[^/]+)\/status(?:es)?\/(\d+)/i
const X_RESERVED = new Set(['home', 'explore', 'search', 'i', 'intent', 'share', 'settings', 'notifications', 'messages', 'hashtag', 'login', 'tos', 'privacy', 'compose', 'signup'])

// what an x.com / twitter.com link points at: { kind: 'post', id } | { kind: 'profile', handle } | null
export function xTarget(u) {
  if (!X_HOSTS.has(u.hostname.replace(/^www\./, '').toLowerCase())) return null
  const status = u.pathname.match(X_STATUS)
  if (status) return { kind: 'post', id: status[1] }
  const handle = u.pathname.split('/')[1] ?? ''
  if (/^[A-Za-z0-9_]{1,15}$/.test(handle) && !X_RESERVED.has(handle.toLowerCase())) return { kind: 'profile', handle }
  return null
}

async function getText(url, accept, ua) {
  const res = await fetch(url, { headers: { 'user-agent': ua, accept }, signal: AbortSignal.timeout(TIMEOUT) })
  if (!res.ok) throw new Error(`X returned HTTP ${res.status}`)
  return res.text()
}

// one post. Its `tombstone` field says why it is gone (deleted, suspended, protected)
export async function fetchPost(id) {
  // the token yt-dlp computes: ((id / 1e15) * Math.PI) in base 36, without zeros and dots
  const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '')
  // this endpoint wants the Googlebot agent (as yt-dlp sends it)
  const body = await getText(`https://cdn.syndication.twimg.com/tweet-result?${new URLSearchParams({ id, token, lang: 'en' })}`, 'application/json', 'Googlebot')
  let tweet
  try { tweet = JSON.parse(body) } catch { throw new Error('X returned no post') }
  if (!tweet?.id_str && !tweet?.tombstone) throw new Error('X returned no post')
  if (!tweet.id_str) throw new Error(tweet.tombstone?.text?.text ? `X: ${tweet.tombstone.text.text}` : 'X post is unavailable')
  return tweet
}

// a profile's latest posts, newest first (X decides how many; about 20)
export async function fetchProfile(handle) {
  const html = await getText(`https://syndication.twitter.com/srv/timeline-profile/screen-name/${encodeURIComponent(handle)}`, 'text/html', 'Mozilla/5.0 (compatible; izie-blog-archiver/1.0; +https://blog.izie.top)')
  const data = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/)
  let entries
  try { entries = JSON.parse(data?.[1] ?? 'null')?.props?.pageProps?.timeline?.entries } catch {}
  if (!Array.isArray(entries)) throw new Error(`no timeline for @${handle} (the account may be private or gone)`)
  const posts = entries.map((e) => e.content?.tweet).filter((t) => t?.id_str)
  if (!posts.length) throw new Error(`no posts for @${handle}`)
  return posts
}

// photos and the best mp4 of a post. Handles both shapes X sends: the timeline's extended_entities,
// and the single-post endpoint's photos/video fields.
export function mediaOf(t) {
  const photos = []
  let video = null
  let poster = null
  for (const m of t.extended_entities?.media ?? t.mediaDetails ?? []) {
    if (m.type === 'photo' && m.media_url_https) photos.push(m.media_url_https)
    if (m.type === 'video' || m.type === 'animated_gif') {
      const mp4 = (m.video_info?.variants ?? []).filter((v) => v.content_type === 'video/mp4' && v.url)
        .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))
      if (mp4[0]) { video = mp4[0].url; poster = m.media_url_https ?? null }
    }
  }
  for (const p of t.photos ?? []) if (p.url) photos.push(p.url)
  if (!video) {
    const mp4 = (t.video?.variants ?? []).filter((v) => v.type === 'video/mp4' || /\.mp4(\?|$)/.test(v.src ?? '')).map((v) => v.src)
    if (mp4.length) { video = mp4.at(-1); poster = t.video?.poster ?? null }
  }
  return { photos: [...new Set(photos)], video, poster }
}
