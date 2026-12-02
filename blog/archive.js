// Snapshot a web page into website/public/cdn/archives/websites/<site>_<utc date-time>/.
//
// The page is fetched, every stylesheet/script/image/font it references is
// downloaded next to it, and all references are rewritten to relative paths so
// the copy works from wherever the cdn is served. Same-site pages that the page
// links to (Nutshell pulls its expandable bits out of sibling .html files) are
// mirrored too, a couple of levels deep.
import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { xTarget, fetchPost, fetchProfile, mediaOf } from './x.js'

const UA = 'Mozilla/5.0 (compatible; izie-blog-archiver/1.0; +https://blog.izie.top)'
const LIMIT = { file: 25 << 20, total: 120 << 20, files: 250, pages: 30, depth: 2, timeout: 20000, parallel: 6 }

const TAG = /<script\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/script\s*>|<style\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/style\s*>|<!--[\s\S]*?-->|<([a-z][\w:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi
const ATTR = /(\s)(src|href|poster|data|srcset|style)(\s*=\s*)("([^"]*)"|'([^']*)'|([^\s"'>]+))/gi
// analytics/ad/tracker hosts from uBlock Origin's privacy list + EasyPrivacy (blog/update-blocklist.js).
// copying their scripts would make every view of an archive report to them.
const BLOCKED = new Set(readFileSync(new URL('./blocklist.txt', import.meta.url), 'utf8').split('\n').filter(Boolean))
const isTracker = (host) => {
  for (let h = host.toLowerCase(); h.includes('.'); h = h.slice(h.indexOf('.') + 1)) if (BLOCKED.has(h)) return true
  return false
}
// returned by the rewrite pass for urls on the tracker list: the whole tag is removed
const DROP = Symbol('drop')
// tags whose src/href/etc. point at things to copy; any other tag only has its style attribute looked at
const URL_TAGS = new Set(['img', 'link', 'source', 'video', 'audio', 'track', 'embed', 'object', 'iframe', 'frame', 'a', 'input', 'script'])
const LINK_RELS = /stylesheet|icon|apple-touch|preload|modulepreload|image_src/i

const unescapeAttr = (s) => s.replace(/&amp;/g, '&').replace(/&#38;/g, '&')
const escapeAttr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
const short = (s) => createHash('sha1').update(s).digest('hex').slice(0, 8)

function resolve(raw, base) {
  raw = raw.trim()
  if (!raw || raw.startsWith('#') || /^(data|mailto|tel|javascript|blob|about):/i.test(raw)) return null
  try {
    const u = new URL(raw, base)
    return /^https?:$/.test(u.protocol) ? u : null
  } catch { return null }
}

const noHash = (u) => { const c = new URL(u); c.hash = ''; return c.href }

// walks every url in an html document; visit(raw, role) returns a replacement or undefined
function transformHtml(html, base, visit) {
  const baseTag = html.match(/<base\b[^>]*\shref\s*=\s*["']?([^"'\s>]+)/i)
  if (baseTag) { try { base = new URL(baseTag[1], base).href } catch {} }

  return html.replace(TAG, (whole, tag, attrs) => {
    if (whole.startsWith('<!--')) return whole
    if (/^<style/i.test(whole)) {
      return whole.replace(/^(<style[^>]*>)([\s\S]*?)(<\/style\s*>)$/i, (_, a, css, z) => a + transformCss(css, base, visit) + z)
    }
    if (/^<script/i.test(whole)) {
      const m = whole.match(/^(<script\b(?:[^>"']|"[^"]*"|'[^']*')*>)([\s\S]*)$/i)
      return rewriteTag('script', m[1].slice(7, -1), base, visit, m[2], '<script')
    }
    if (tag.toLowerCase() === 'base') return ''
    return rewriteTag(tag.toLowerCase(), attrs, base, visit)
  })
}

function rewriteTag(tag, attrs, base, visit, rest = '', open = `<${tag}`) {
  const rel = attrs.match(/\srel\s*=\s*["']?([^"'>]*)/i)?.[1] || ''
  attrs = attrs.replace(/\s(integrity|crossorigin|nonce)(\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/gi, '')
  let dropped = false
  attrs = attrs.replace(ATTR, (whole, sp, name, eq, val, dq, sq, bare) => {
    name = name.toLowerCase()
    if (name !== 'style' && !URL_TAGS.has(tag)) return whole
    const value = unescapeAttr(dq ?? sq ?? bare ?? '')
    let out
    if (name === 'style') out = transformCss(value, base, visit)
    else if (name === 'srcset') {
      out = value.split(',').map((part) => {
        const [u, ...desc] = part.trim().split(/\s+/)
        const out = visit(u, 'asset', base)
        if (out === DROP) dropped = true
        return [out === DROP ? u : out ?? u, ...desc].join(' ')
      }).join(', ')
    } else if (name === 'href' && tag === 'link') {
      out = LINK_RELS.test(rel) ? visit(value, 'asset', base) : visit(value, 'link', base)
    } else if (name === 'href') out = tag === 'a' ? visit(value, 'page', base) : undefined
    else if (name === 'src' && (tag === 'iframe' || tag === 'frame')) out = visit(value, 'page', base)
    else out = visit(value, 'asset', base)
    if (out === DROP) { dropped = true; return whole }
    return `${sp}${name}${eq}"${escapeAttr(out ?? value)}"`
  })
  return dropped ? '' : `${open}${attrs}>${rest}`
}

function transformCss(css, base, visit) {
  return css.replace(/url\(\s*(['"]?)([^)'"]*?)\1\s*\)|@import\s+(['"])([^'"]*)\3/gi, (whole, q, u1, q2, u2) => {
    const raw = u1 ?? u2
    let out = visit(raw, 'asset', base)
    if (out === undefined) return whole
    if (out === DROP) out = 'data:,'
    return u1 !== undefined ? `url("${out}")` : `@import "${out}"`
  })
}

function decode(buf, contentType) {
  let charset = contentType.match(/charset=["']?([\w-]+)/i)?.[1]
  charset ||= buf.subarray(0, 2048).toString('latin1').match(/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i)?.[1]
  try { return new TextDecoder(charset || 'utf-8').decode(buf) } catch { return buf.toString('utf8') }
}

async function get(url) {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': UA, accept: 'text/html,*/*;q=0.8' },
    signal: AbortSignal.timeout(LIMIT.timeout),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  if (+res.headers.get('content-length') > LIMIT.file) throw new Error('file too large')
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length > LIMIT.file) throw new Error('file too large')
  const type = res.headers.get('content-type') || ''
  return { buf, type, mime: type.split(';')[0].trim().toLowerCase(), url: res.url }
}

// one folder per snapshot: <site>_<utc stamp>, with -2, -3... if two land in the same second
async function newArchiveDir(archivesDir, site, at) {
  const stamp = at.toISOString().replace(/\.\d+Z$/, '').replace(/[-:]/g, '').replace('T', '-')
  let name = `${site}_${stamp}`
  await mkdir(archivesDir, { recursive: true })
  for (let n = 2; ; n++) {
    try { await mkdir(path.join(archivesDir, name)); break } catch (e) {
      if (e.code !== 'EEXIST') throw e
      name = `${site}_${stamp}-${n}`
    }
  }
  return { name, outDir: path.join(archivesDir, name) }
}

// ---- X / Twitter ----
// X pages are scripts, so mirroring them keeps nothing. Posts and profiles are read with ./x.js and
// written as static pages: plain HTML and CSS, no scripts, with the media copied next to them.
const PROFILE_POSTS = 30
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4' }
const when = (iso) => {
  const d = new Date(iso)
  return isNaN(d) ? '' : `${d.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })} UTC`
}

function tweetText(t) {
  let text = t.full_text ?? t.text ?? ''
  for (const m of t.entities?.media ?? []) text = text.replace(m.url, '')   // the picture is shown below, not as a link
  let html = esc(text)
  // only web links become anchors; anything else (javascript:, data:) is left as plain text
  for (const u of t.entities?.urls ?? []) {
    if (!u.url || !/^https?:\/\//i.test(u.expanded_url ?? '')) continue
    html = html.replace(esc(u.url), () => `<a href="${esc(u.expanded_url)}">${esc(u.display_url ?? u.expanded_url)}</a>`)
  }
  return html.trim().replace(/\n/g, '<br>')
}

// X's media and avatars only come from X's own CDN, over https
const X_MEDIA_HOSTS = new Set(['pbs.twimg.com', 'video.twimg.com', 'abs.twimg.com'])
function xMediaOk(url) {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && X_MEDIA_HOSTS.has(u.hostname)
  } catch { return false }
}

// downloads each url once (avatars repeat across posts); `rel` is the path without extension
function saver(outDir, skipped, saved) {
  const done = new Map()
  let total = 0
  return async (url, rel) => {
    if (done.has(url)) return done.get(url)
    let file = null
    if (!xMediaOk(url)) skipped.push(`${url} (not an X media host)`)
    else if (total >= LIMIT.total) skipped.push(`${url} (archive is full)`)
    else {
      try {
        const r = await get(url)
        total += r.buf.length
        const ext = EXT[r.mime] ?? (path.posix.extname(new URL(url).pathname).slice(1) || 'bin')
        file = `${rel}.${ext}`
        await mkdir(path.dirname(path.join(outDir, file)), { recursive: true })
        await writeFile(path.join(outDir, file), r.buf)
        saved.push(file)
      } catch (e) { skipped.push(`${url} (${e.message})`) }
    }
    done.set(url, file)
    return file
  }
}

// everything a post shows, downloaded: photos, video, avatar, and one level of quoted post
async function saveTweet(t, save, prefix, depth = 0) {
  const src = t.retweeted_status ?? t
  const media = mediaOf(src)
  const photos = []
  for (let i = 0; i < media.photos.length; i++) {
    const file = await save(media.photos[i], `${prefix}-${i + 1}`)
    if (file) photos.push(file)
  }
  const video = media.video ? await save(media.video, `${prefix}-video`) : null
  const poster = video && media.poster ? await save(media.poster, `${prefix}-poster`) : null
  const avatarUrl = src.user?.profile_image_url_https?.replace('_normal', '_400x400')
  // names in the archive come from validated ids only, so X data can never pick a path
  const userKey = /^\d+$/.test(src.user?.id_str ?? '') ? src.user.id_str : null
  const avatar = avatarUrl && userKey ? await save(avatarUrl, `avatars/${userKey}`) : null
  const quoteSrc = src.quoted_status ?? src.quoted_tweet
  const quoted = quoteSrc && depth === 0 ? await saveTweet(quoteSrc, save, `${prefix}-quote`, 1) : null
  return { t: src, repostedBy: t.retweeted_status ? t.user?.screen_name ?? null : null, photos, video, poster, avatar, quoted }
}

// one post as markup. `p` comes from saveTweet; nested posts (quotes) get the smaller layout
function postHtml(p, nested = false) {
  const t = p.t
  const u = t.user ?? {}
  const grid = (files) => files.length ? `<div class="pics n${Math.min(files.length, 4)}">${files.map((f) => `<img src="${esc(f)}" alt="picture from the post" loading="lazy">`).join('')}</div>` : ''
  const video = p.video ? `<video controls preload="metadata" playsinline${p.poster ? ` poster="${esc(p.poster)}"` : ''} src="${esc(p.video)}"></video>` : ''
  const who = `${esc(u.name)}${u.is_blue_verified ? ' <span aria-label="verified">✓</span>' : ''}`
  const head = nested
    ? `<p class="who"><b>${who}</b> <span>@${esc(u.screen_name)}</span></p>`
    : `<div class="head">${p.avatar ? `<img class="avatar" src="${esc(p.avatar)}" alt="">` : ''}<div><div class="name">${who}</div><div class="handle">@${esc(u.screen_name)}</div></div></div>`
  const repost = p.repostedBy ? `<p class="repost">reposted by @${esc(p.repostedBy)}</p>` : ''
  const quote = p.quoted ? `<blockquote class="quote">${postHtml(p.quoted, true)}</blockquote>` : ''
  const link = u.screen_name && t.id_str ? `https://x.com/${u.screen_name}/status/${t.id_str}` : ''
  const counts = [['favorite_count', 'likes'], ['reply_count', 'replies'], ['retweet_count', 'reposts']]
    .map(([k, label]) => t[k] !== undefined ? `<span>${t[k]} ${label}</span>` : '').join('')
  const stats = !nested && counts ? `<div class="stats">${counts}</div>` : ''
  const stamp = `<p><time datetime="${esc(t.created_at)}">${link ? `<a href="${esc(link)}">${esc(when(t.created_at))}</a>` : esc(when(t.created_at))}</time></p>`
  return `<${nested ? 'div' : 'article'}${nested ? ' class="inner"' : ''}>${repost}${head}<p class="text">${tweetText(t)}</p>${grid(p.photos)}${video}${quote}${nested ? '' : stamp}${stats}</${nested ? 'div' : 'article'}>`
}

const PAGE_CSS = `:root { color-scheme: light dark; --bg: #fff; --fg: #0f1419; --muted: #536471; --line: #eff3f4; --link: #1d9bf0; --card: #f7f9f9 }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --bg: #000; --fg: #e7e9ea; --muted: #71767b; --line: #2f3336; --link: #1d9bf0; --card: #16181c } }
:root[data-theme="dark"] { --bg: #000; --fg: #e7e9ea; --muted: #71767b; --line: #2f3336; --link: #1d9bf0; --card: #16181c }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.4 system-ui, -apple-system, sans-serif }
main { max-width: 600px; margin: 0 auto; padding: 16px; box-sizing: border-box }
.note { color: var(--muted); font-size: 13px; margin: 0 0 12px }
a { color: var(--link) }
article { border: 1px solid var(--line); border-radius: 16px; padding: 12px 16px; margin: 0 0 12px; overflow-wrap: anywhere }
.head { display: flex; gap: 12px; align-items: center }
.avatar { width: 40px; height: 40px; border-radius: 50%; flex: none }
.name { font-weight: 700 } .handle, time, .stats, .repost { color: var(--muted) }
.repost { font-size: 13px; margin: 0 0 8px }
.text { font-size: 17px; margin: 12px 0 }
.pics { display: grid; grid-template-columns: 1fr 1fr; gap: 2px; border-radius: 16px; overflow: hidden; border: 1px solid var(--line); margin: 12px 0 }
.pics.n1 { grid-template-columns: 1fr }
.pics img { display: block; width: 100%; height: 100%; object-fit: cover; aspect-ratio: 16 / 9; background: var(--card) }
video { display: block; width: 100%; border-radius: 16px; margin: 12px 0; background: #000 }
.quote { margin: 12px 0 0; border: 1px solid var(--line); border-radius: 16px; padding: 10px 12px; background: var(--card) }
.quote p { margin: 4px 0 } .quote .who span { color: var(--muted) }
.quote .pics, .quote video { margin: 8px 0 }
.stats { display: flex; gap: 20px; font-size: 14px; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line) }
details { margin-top: 16px; font-size: 14px; color: var(--muted) }
summary { cursor: pointer }
details[open] summary { color: var(--fg) }`

const page = ({ title, source, at, body }) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<!-- archived from ${esc(source)} on ${at} -->
<title>${esc(title)}</title>
<style>
${PAGE_CSS}
</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`

async function archiveTweet(id, input, archivesDir) {
  const at = new Date()
  const iso = at.toISOString()
  const t = await fetchPost(id)
  const { name, outDir } = await newArchiveDir(archivesDir, 'x.com', at)
  const skipped = []
  const saved = []
  const p = await saveTweet(t, saver(outDir, skipped, saved), 'media')
  const html = page({
    title: `${t.user?.name ?? 'post'} on X`, source: input, at: iso,
    body: `<p class="note">Archived copy of <a href="${esc(input)}">this post on X</a>, saved ${esc(when(iso))}. No scripts; the media is stored here.</p>
${postHtml(p)}
<details><summary>post data</summary><p>The raw response from X is saved as <a href="tweet.json">tweet.json</a>.</p></details>`,
  })
  await writeFile(path.join(outDir, 'index.html'), html)
  await writeFile(path.join(outDir, 'tweet.json'), JSON.stringify(t, null, 2))
  const files = saved.length + 2
  await writeFile(path.join(outDir, 'archive.json'), JSON.stringify({ source: input, finalUrl: input, at: iso, files, skipped }, null, 2))
  return { name, href: `/cdn/archives/websites/${name}/`, at: iso, files, skipped: skipped.length }
}

// a profile: its latest posts on one page, each with its media; the raw timeline is kept as posts.json
async function archiveProfile(handle, input, archivesDir) {
  const at = new Date()
  const iso = at.toISOString()
  const posts = await fetchProfile(handle)
  const { name, outDir } = await newArchiveDir(archivesDir, `x.com_${handle}`, at)
  const skipped = []
  const saved = []
  const save = saver(outDir, skipped, saved)
  const shown = []
  for (const t of posts.slice(0, PROFILE_POSTS)) {
    if (/^\d+$/.test(t.id_str ?? '')) shown.push(await saveTweet(t, save, `media/${t.id_str}`))
  }
  const html = page({
    title: `@${handle} on X`, source: input, at: iso,
    body: `<p class="note">@${esc(handle)} on X, the latest ${shown.length} posts, saved ${esc(when(iso))}. No scripts; the media is stored here.</p>
${shown.map((p) => postHtml(p)).join('\n')}
<details><summary>post data</summary><p>The raw timeline is saved as <a href="posts.json">posts.json</a>.</p></details>`,
  })
  await writeFile(path.join(outDir, 'index.html'), html)
  await writeFile(path.join(outDir, 'posts.json'), JSON.stringify(posts.slice(0, PROFILE_POSTS), null, 2))
  const files = saved.length + 2
  await writeFile(path.join(outDir, 'archive.json'), JSON.stringify({ source: input, finalUrl: input, at: iso, files, skipped }, null, 2))
  return { name, href: `/cdn/archives/websites/${name}/`, at: iso, files, skipped: skipped.length }
}

export async function archiveUrl(input, archivesDir) {
  const start = new URL(input)
  if (!/^https?:$/.test(start.protocol)) throw new Error('only http(s) links can be archived')

  const target = xTarget(start)
  if (target?.kind === "post") return archiveTweet(target.id, input, archivesDir)
  if (target?.kind === "profile") return archiveProfile(target.handle, input, archivesDir)

  const first = await get(start.href)
  const at = new Date()
  const site = start.hostname.replace(/^www\./, '').replace(/[^a-z0-9.-]/gi, '-')
  const { name, outDir } = await newArchiveDir(archivesDir, site, at)

  const rootUrl = new URL(first.url)
  const root = { origin: rootUrl.origin, dir: rootUrl.pathname.replace(/[^/]*$/, '') }
  const isHtml = (m) => m === 'text/html' || m === 'application/xhtml+xml'

  // plain file (pdf, image, zip...): store it as-is, nothing to rewrite
  if (!isHtml(first.mime)) {
    const file = localRel(rootUrl, root, false).replace(/\/index\.html$/, '') || 'file'
    const fileName = path.posix.basename(file)
    await writeFile(path.join(outDir, fileName), first.buf)
    await writeFile(path.join(outDir, 'archive.json'), JSON.stringify({ source: input, finalUrl: first.url, at: at.toISOString(), files: [fileName] }, null, 2))
    return { name, href: `/cdn/archives/websites/${name}/${encodeURIComponent(fileName)}`, at: at.toISOString(), files: 1, skipped: 0 }
  }

  const stored = new Map()      // url (no hash) -> path inside the archive
  const used = new Set()
  const pages = new Set()       // stored paths that are html documents (referenced as dir/)
  const docs = []               // text documents needing a rewrite pass
  const binaries = []
  const skipped = []
  const seen = new Set()
  let total = 0

  function claim(rel) {
    let p = rel, n = 2
    while (used.has(p)) p = rel.replace(/(\.[^./]*)?$/, `~${n++}$1`)
    used.add(p)
    return p
  }

  const rootKey = noHash(rootUrl)
  stored.set(rootKey, claim('index.html'))
  pages.add('index.html')
  docs.push({ url: rootKey, base: rootKey, stored: 'index.html', kind: 'html', text: decode(first.buf, first.type) })
  seen.add(rootKey)
  const queue = []
  function scan(doc, depth) {
    const visit = (raw, role, base) => {
      const u = resolve(unescapeAttr(raw), base)
      if (!u) return undefined
      const key = noHash(u)
      if (seen.has(key)) return undefined
      if (role === 'link' || (role !== 'page' && isTracker(u.hostname))) return undefined
      if (role === 'page') {
        const ext = path.posix.extname(u.pathname).toLowerCase()
        const inSite = u.origin === root.origin && u.pathname.startsWith(root.dir) && (!ext || ext === '.html' || ext === '.htm')
        if (!inSite || depth >= LIMIT.depth) return undefined
      }
      seen.add(key)
      queue.push({ url: key, role, depth: depth + 1 })
      return undefined
    }
    if (doc.kind === 'html') transformHtml(doc.text, doc.base, visit)
    else transformCss(doc.text, doc.base, (raw, role, base) => visit(raw, 'asset', base))
  }

  scan(docs[0], 0)

  async function work() {
    while (queue.length) {
      const item = queue.shift()
      if (docs.length + binaries.length >= LIMIT.files || total >= LIMIT.total) { skipped.push(item.url); continue }
      if (item.role === 'page' && pages.size >= LIMIT.pages) { skipped.push(item.url); continue }
      try {
        const r = await get(item.url)
        const u = new URL(r.url)
        const html = isHtml(r.mime)
        // pages we crawl stay on the site
        if (html && !(u.origin === root.origin && u.pathname.startsWith(root.dir))) { skipped.push(`${item.url} (page is off-site)`); continue }
        total += r.buf.length
        const css = r.mime === 'text/css' || (/\.css$/i.test(u.pathname) && r.mime.startsWith('text/'))
        const rel = claim(localRel(new URL(item.url), root, html))
        stored.set(item.url, rel)
        if (r.url !== item.url) stored.set(noHash(r.url), rel)
        if (html) {
          pages.add(rel)
          const doc = { url: item.url, base: noHash(r.url), stored: rel, kind: 'html', text: decode(r.buf, r.type) }
          docs.push(doc); scan(doc, item.depth)
        } else if (css) {
          const doc = { url: item.url, base: noHash(r.url), stored: rel, kind: 'css', text: decode(r.buf, r.type) }
          docs.push(doc); scan(doc, item.depth)
        } else binaries.push({ stored: rel, buf: r.buf })
      } catch (e) { skipped.push(`${item.url} (${e.message})`) }
    }
  }
  // tiny worker pool; scanning a document can add to the queue while others are fetching
  for (let idle = 0; idle < 50; idle++) {
    await Promise.all(Array.from({ length: LIMIT.parallel }, work))
    if (!queue.length) break
  }

  // second pass: point every mirrored reference at its local copy
  const iso = at.toISOString()
  for (const doc of docs) {
    const visit = (raw, role, base) => {
      const u = resolve(unescapeAttr(raw), base)
      if (!u) return undefined
      if (role !== 'page' && role !== 'link' && isTracker(u.hostname)) return DROP
      const local = stored.get(noHash(u))
      if (local) {
        const target = pages.has(local) ? path.posix.dirname(local) : local
        let ref = path.posix.relative(path.posix.dirname(doc.stored), target)
        ref = ref.split('/').map(encodeURIComponent).join('/')
        if (pages.has(local)) ref = ref ? `${ref}/` : './'
        return ref + u.hash
      }
      // not mirrored: a relative reference would now point into the archive, so make it absolute
      return /^[a-z][a-z0-9+.-]*:|^\/\//i.test(raw.trim()) ? undefined : u.href
    }
    let text = doc.kind === 'html' ? transformHtml(doc.text, doc.base, visit) : transformCss(doc.text, doc.base, (raw, role, base) => visit(raw, 'asset', base))
    if (doc.kind === 'html') {
      text = text.replace(/(<meta[^>]+charset\s*=\s*["']?)[\w-]+/i, '$1utf-8')
      const note = `<!-- archived from ${input} on ${iso} -->`
      text = /<head[^>]*>/i.test(text) ? text.replace(/<head[^>]*>/i, (m) => `${m}\n${note}`) : `${note}\n${text}`
    }
    await put(outDir, doc.stored, Buffer.from(text, 'utf8'))
  }
  for (const b of binaries) await put(outDir, b.stored, b.buf)

  const files = docs.length + binaries.length
  await writeFile(path.join(outDir, 'archive.json'), JSON.stringify({ source: input, finalUrl: first.url, at: iso, files, skipped }, null, 2))
  return { name, href: `/cdn/archives/websites/${name}/`, at: iso, files, skipped: skipped.length }
}

async function put(dir, rel, buf) {
  const file = path.join(dir, ...rel.split('/'))
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, buf)
}

// where a url lives inside the archive: same-site urls under the page's folder keep
// their relative path, everything else goes in _ext/<host>/...; html becomes <dir>/index.html
function localRel(u, root, html) {
  let p = u.origin === root.origin && u.pathname.startsWith(root.dir)
    ? u.pathname.slice(root.dir.length)
    : `_ext/${u.host.replace(/:/g, '-')}${u.pathname}`
  try { p = decodeURIComponent(p) } catch {}
  const trailing = p === '' || p.endsWith('/')
  const segs = p.split('/').filter((s) => s && s !== '.' && s !== '..').map((s) => s.replace(/[^\w.\-+@~=, ]/g, '_'))
  if (u.search && segs.length) segs[segs.length - 1] = segs[segs.length - 1].replace(/(\.[^.]*)?$/, `~${short(u.search)}$1`)
  if (html) {
    if (segs.length && !trailing) segs[segs.length - 1] = segs[segs.length - 1].replace(/\.html?$/i, '')
    if (segs[segs.length - 1] === 'index') segs.pop()
    segs.push('index.html')
  } else if (trailing || !segs.length) segs.push('index.html')
  return segs.join('/')
}
