// Local blog editor: node blog/server.js  ->  http://localhost:4747/admin
// Serves the built blog (and the shared /cdn) for previewing, plus the editing API.
// It only listens on 127.0.0.1; publishing is the normal git push (scripts/deploy.fish).
import http from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { archiveUrl } from './archive.js'
import { build } from './build.js'
import { getMode, listComments, removeComment, setMode, setStatus } from './comments-admin.js'
import { commitAndPush, git } from './git.js'
import { externalLinks } from './markdown.js'
import { ARCHIVES, CDN, COMMENT_SETTINGS, PUBLIC, REPO, SITE, attachmentLink, attachmentName, deletePost, getPost, listPosts, readArchives, savePost, slugify, tagSlug, writeArchives } from './store.js'

const PORT = Number(process.env.PORT) || 4747
const ADMIN = path.join(REPO, 'website/public/__admin/blog') // the editor UI is shared with the online version
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.xml': 'application/xml', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.pdf': 'application/pdf', '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
}
const MAX_UPLOAD = 200 << 20

const send = (res, status, body, type = 'application/json') => {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
  res.end(type === 'application/json' ? JSON.stringify(body) : body)
}

async function readBody(req, limit = 1 << 20) {
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > limit) throw Object.assign(new Error('too big'), { status: 413 })
    chunks.push(c)
  }
  return Buffer.concat(chunks)
}

async function serveFile(res, root, rel) {
  let file = path.join(root, decodeURIComponent(rel))
  if (!file.startsWith(root + path.sep) && file !== root) return false
  try {
    let s = await stat(file)
    if (s.isDirectory()) {
      if (rel && !rel.endsWith('/')) { res.writeHead(301, { location: `/${rel}/` }); res.end(); return true }
      file = path.join(file, 'index.html')
      s = await stat(file)
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' })
    res.end(await readFile(file))
    return true
  } catch { return false }
}

// archive any links in the post we haven't snapshotted yet
async function archiveLinks(body, refresh) {
  const archives = await readArchives()
  const made = [], failed = []
  for (const url of externalLinks(body)) {
    if (archives[url] && !refresh) continue
    try {
      const a = await archiveUrl(url, ARCHIVES)
      archives[url] = { href: a.href, at: a.at }
      made.push({ url, href: a.href, files: a.files, skipped: a.skipped })
      await writeArchives(archives)
    } catch (e) { failed.push({ url, error: e.message }) }
  }
  return { made, failed }
}

async function uploadFile(req, url) {
  const buf = await readBody(req, MAX_UPLOAD)
  const year = String(new Date().getFullYear())
  const dir = path.join(CDN, 'blog', year)
  await mkdir(dir, { recursive: true })
  const file = await attachmentName(url.searchParams.get('name') || 'file', buf, [dir])
  await writeFile(path.join(dir, file.name), buf)
  return attachmentLink(year, file)
}

// publishing = a git commit of the blog's files, then a push (see git.js)
let publishing = false

async function publish(title) {
  if (publishing) throw Object.assign(new Error('already publishing'), { status: 409 })
  publishing = true
  try {
    return await commitAndPush(`blog: ${title || 'update'}`)
  } finally {
    publishing = false
  }
}

// previewing a post here can talk to a `wrangler dev` worker (COMMENTS_API=http://localhost:8787)
async function proxyComments(req, res, url) {
  if (req.method === 'POST' && req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return send(res, 403, { error: 'bad origin' })
  const upstream = await fetch(`${process.env.COMMENTS_API}/api/comments${url.search}`, {
    method: req.method,
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '127.0.0.1' },
    body: req.method === 'POST' ? await readBody(req) : undefined,
  })
  res.writeHead(upstream.status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(await upstream.text())
}

async function api(req, res, url) {
  const parts = url.pathname.split('/').slice(2)
  const body = () => readBody(req).then((b) => JSON.parse(b.toString() || '{}'))

  if (parts[0] === 'upload' && req.method === 'POST') return send(res, 200, await uploadFile(req, url))
  if (parts[0] === 'git' && req.method === 'GET') return send(res, 200, { branch: await git('branch', '--show-current').catch(() => '') })
  if (parts[0] === 'publish' && req.method === 'POST') {
    const slug = String((await body()).slug || '')
    const title = /^[\p{L}\p{N}-]+$/u.test(slug) ? (await getPost(slug).catch(() => null))?.title : ''
    return send(res, 200, await publish(title))
  }
  if (parts[0] === 'moderation') {
    if (parts[1] === 'mode') {
      if (req.method === 'PUT') await setMode((await body()).mode)
      return send(res, 200, { mode: await getMode() })
    }
    if (parts[1] === 'comments' && !parts[2] && req.method === 'GET') return send(res, 200, await listComments(url.searchParams.get('status')))
    if (parts[1] === 'comments' && req.method === 'PUT') { await setStatus(parts[2], (await body()).status); return send(res, 200, { ok: true }) }
    if (parts[1] === 'comments' && req.method === 'DELETE') { await removeComment(parts[2]); return send(res, 200, { ok: true }) }
    return send(res, 404, { error: 'not found' })
  }
  if (parts[0] !== 'posts') return send(res, 404, { error: 'not found' })

  if (!parts[1] && req.method === 'GET') return send(res, 200, (await listPosts()).map(({ body, ...p }) => p))
  const slug = parts[1]
  if (!/^[\p{L}\p{N}-]+$/u.test(slug || '')) return send(res, 400, { error: 'bad slug' })

  if (req.method === 'GET') return send(res, 200, await getPost(slug))
  if (req.method === 'DELETE') { await deletePost(slug); await build(); return send(res, 200, { ok: true }) }
  if (req.method === 'PUT') {
    const data = await body()
    if (!data.title?.trim()) return send(res, 400, { error: 'needs a title' })
    let finalSlug = slug
    if (slug === 'new') {
      const taken = new Set((await listPosts()).map((p) => p.slug))
      const base = slugify(data.title)
      finalSlug = base
      for (let n = 2; taken.has(finalSlug); n++) finalSlug = `${base}-${n}`
    }
    const post = {
      slug: finalSlug,
      title: data.title.trim(),
      date: data.date || new Date().toISOString().slice(0, 16),
      tags: [...new Set(String(data.tags || '').split(',').map(tagSlug).filter(Boolean))],
      draft: !!data.draft,
      comments: COMMENT_SETTINGS.includes(data.comments) ? data.comments : '',
      // the editor has no description field, so keep the one already in the file
      description: data.description ?? (await getPost(finalSlug).catch(() => null))?.description ?? '',
      body: data.body || '',
    }
    await savePost(post)
    // snapshots are public files, so a draft's links wait until it isn't one
    const archived = post.draft ? { made: [], failed: [] } : await archiveLinks(post.body, !!data.refresh)
    await build()
    return send(res, 200, { slug: finalSlug, archived })
  }
  send(res, 405, { error: 'method not allowed' })
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`)
    // this can write files and fetch arbitrary urls, so refuse anything not from this page itself
    const host = req.headers.host || ''
    if (host !== `localhost:${PORT}` && host !== `127.0.0.1:${PORT}`) return send(res, 403, { error: 'bad host' })
    if (url.pathname === '/api/comments' && process.env.COMMENTS_API) return await proxyComments(req, res, url)
    if (url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && (req.headers['x-blog'] !== '1' || (req.headers.origin && req.headers.origin !== `http://${host}`))) {
        return send(res, 403, { error: 'bad origin' })
      }
      return await api(req, res, url)
    }
    if (url.pathname === '/admin') { res.writeHead(301, { location: '/admin/' }); return res.end() }
    if (url.pathname.startsWith('/admin/')) {
      if (await serveFile(res, ADMIN, url.pathname.slice('/admin/'.length) || 'index.html')) return
    } else if (process.env.BLOG_ARCHIVES_DIR && url.pathname.startsWith('/cdn/archives/websites/') && await serveFile(res, ARCHIVES, url.pathname.slice('/cdn/archives/websites/'.length))) return
    else if (await serveFile(res, SITE, url.pathname.slice(1))) return
    else if ((url.pathname.startsWith('/cdn/') || url.pathname === '/favicon.svg') && await serveFile(res, PUBLIC, url.pathname.slice(1))) return
    send(res, 404, 'not found', 'text/plain; charset=utf-8')
  } catch (e) {
    send(res, e.status || 500, { error: e.code === 'ENOENT' ? 'not found' : e.message })
  }
}).listen(PORT, '127.0.0.1', () => {
  const editor = `http://localhost:${PORT}/admin/`
  console.log(`blog editor: ${editor}   preview: http://localhost:${PORT}/`)
  // open it in the browser (pass --no-open, or set BLOG_NO_OPEN=1, to skip)
  if (process.argv.includes('--no-open') || process.env.BLOG_NO_OPEN) return
  const [cmd, ...rest] = process.platform === 'darwin' ? ['open'] : process.platform === 'win32' ? ['cmd', '/c', 'start', ''] : ['xdg-open']
  execFile(cmd, [...rest, editor], () => {})
})
