// Private drafts for the online editor, in D1 (tables `drafts` and `draft_files`, blog/schema.sql).
// Nothing here touches the repo until a draft is published. blog/cli.js uses the same tables.
import { commitFiles, fileSha, gitBlobSha, listDir } from './blog-github.js'
import { attachmentsIn } from '../../blog/links.js'
import { postPage } from '../../blog/page.js'
import { attachmentLink, attachmentParts, serializePost } from '../../blog/post-format.js'

const PART = 900_000 // a D1 row takes 2MB; hex() of a part has to fit that too (the cli reads it so)
const PRIVATE = { 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex, nofollow', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }
const INLINE = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8',
}
const err = (status, message) => Object.assign(new Error(message), { status })
const noTable = (e) => /no such table: draft/.test(e.message)
const setup = (e) => { throw noTable(e) ? err(503, "drafts aren't set up yet: run blog/schema.sql on the database") : e }
const q = (env, sql, ...values) => env.COMMENTS.prepare(sql).bind(...values)

export const listDrafts = async (env) => {
  try { return (await q(env, 'SELECT slug, text, updated, rev FROM drafts ORDER BY updated DESC').all()).results } catch (e) {
    if (noTable(e)) return [] // no tables, so no drafts to hide; saving one will say what's wrong
    throw e
  }
}
export const getDraft = async (env, slug) => {
  try { return await q(env, 'SELECT slug, text, updated, rev, base FROM drafts WHERE slug = ?', slug).first() } catch (e) {
    if (noTable(e)) return null
    throw e
  }
}

// the new rev, or null if there's already a draft with this slug
export async function createDraft(env, slug, text, base = null) {
  const rev = crypto.randomUUID()
  const row = await q(env, 'INSERT INTO drafts (slug, text, updated, rev, base) VALUES (?, ?, ?, ?, ?) ON CONFLICT (slug) DO NOTHING RETURNING rev', slug, text, new Date().toISOString(), rev, base).first().catch(setup)
  return row ? rev : null
}

// the new rev, or null if it changed since `old`
export async function updateDraft(env, slug, text, old) {
  const rev = crypto.randomUUID()
  const row = await q(env, 'UPDATE drafts SET text = ?, updated = ?, rev = ? WHERE slug = ? AND rev = ? RETURNING rev', text, new Date().toISOString(), rev, slug, old).first().catch(setup)
  return row ? rev : null
}

// with a rev, only if the draft hasn't changed since; files go with the row or not at all
export async function deleteDraft(env, slug, rev) {
  const match = rev ? 'slug = ? AND rev = ?' : 'slug = ?'
  const values = rev ? [slug, rev] : [slug]
  const [, gone] = await env.COMMENTS.batch([
    q(env, `DELETE FROM draft_files WHERE slug = ? AND EXISTS (SELECT 1 FROM drafts WHERE ${match})`, slug, ...values),
    q(env, `DELETE FROM drafts WHERE ${match} RETURNING slug`, ...values),
  ])
  return gone.results.length > 0
}

// a new draft's slug, or null if it's taken by another draft or a page already on the site
export async function freeSlug(env, url, slug) {
  if (await getDraft(env, slug)) return null
  const page = await env.ASSETS.fetch(new Request(new URL(`/__subdomains/blog/post/${encodeURIComponent(slug)}/`, url)))
  return page.status === 404 ? slug : null
}

// ---- attachments
const parts = async (env, slug, name) => (await q(env, 'SELECT part, length(data) AS size FROM draft_files WHERE slug = ? AND name = ? ORDER BY part', slug, name).all()).results

// reads [start, end) a couple of MB at a time (D1 hands blobs over as arrays, which are big in memory)
function fileStream(env, slug, name, list, start, end) {
  const wanted = []
  let at = 0
  for (const p of list) {
    if (at + p.size > start && at < end) wanted.push({ ...p, at })
    at += p.size
  }
  let next = 0
  return new ReadableStream({
    async pull(controller) {
      if (next >= wanted.length) return controller.close()
      const group = [wanted[next++]]
      for (let size = group[0].size; next < wanted.length && size + wanted[next].size <= 2 * PART; size += wanted[next++].size) group.push(wanted[next])
      const { results } = await q(env, 'SELECT part, data FROM draft_files WHERE slug = ? AND name = ? AND part BETWEEN ? AND ? ORDER BY part', slug, name, group[0].part, group.at(-1).part).all()
      if (results.length !== group.length) return controller.error(new Error('the file changed while reading it'))
      results.forEach((row, i) => {
        const bytes = new Uint8Array(row.data)
        controller.enqueue(bytes.subarray(Math.max(0, start - group[i].at), Math.min(bytes.length, end - group[i].at)))
      })
    },
  })
}

async function readFile(env, slug, name) {
  const list = await parts(env, slug, name)
  const total = list.reduce((n, p) => n + p.size, 0)
  return new Uint8Array(await new Response(fileStream(env, slug, name, list, 0, total)).arrayBuffer())
}

export async function saveDraftFile(env, url, slug, original, bytes) {
  const { raw, stem, ext } = attachmentParts(original)
  const year = String(new Date().getUTCFullYear())
  const hashed = async () => `${stem}-${(await gitBlobSha(bytes)).slice(0, 8)}${ext}`
  const same = (other) => other.length === bytes.length && other.every((b, i) => b === bytes[i])
  const publicBytes = async (name) => {
    const res = await env.ASSETS.fetch(new Request(new URL(`/cdn/blog/${year}/${encodeURIComponent(name)}`, url)))
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : null
  }
  let name = `${stem}${ext}`
  let live = await publicBytes(name)
  // another file already has this name (public, another draft's, or this draft's): keep both
  const drafts = (await q(env, 'SELECT DISTINCT slug FROM draft_files WHERE name = ?', `${year}/${name}`).all()).results
  let taken = (live && !same(live)) || drafts.some((d) => d.slug !== slug)
  if (!taken && drafts.length) taken = !same(await readFile(env, slug, `${year}/${name}`))
  if (taken) {
    name = await hashed()
    live = await publicBytes(name)
  }
  const link = attachmentLink(year, { raw, stem, ext, name })
  if (live) return link // the same file is public already

  // written under a temporary name and renamed, so a half finished upload is never used
  const temp = `.upload-${crypto.randomUUID()}`
  for (let part = 0, at = 0; at < bytes.length || !part; part++, at += PART) {
    await q(env, 'INSERT INTO draft_files (slug, name, part, data) VALUES (?, ?, ?, ?)', slug, temp, part, bytes.slice(at, at + PART)).run().catch(setup)
  }
  await env.COMMENTS.batch([
    q(env, 'DELETE FROM draft_files WHERE slug = ? AND name = ?', slug, `${year}/${name}`),
    q(env, 'UPDATE draft_files SET name = ? WHERE slug = ? AND name = ?', `${year}/${name}`, slug, temp),
  ])
  return link
}

// null if there's no such file
export async function draftFile(env, request, slug, name) {
  try { name = decodeURIComponent(name) } catch { return null }
  if (!/^\d{4}\/[\w.-]+$/.test(name)) return null
  const list = await parts(env, slug, name).catch((e) => { if (noTable(e)) return []; throw e })
  if (!list.length) return null
  const total = list.reduce((n, p) => n + p.size, 0)
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  const headers = new Headers({
    ...PRIVATE,
    'content-type': INLINE[ext] || 'application/octet-stream',
    'accept-ranges': 'bytes',
    // an svg or anything else opened directly must not run as a page of this site
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  })
  if (!INLINE[ext]) headers.set('content-disposition', 'attachment')
  let start = 0, end = total, status = 200
  const range = request.headers.get('range')?.match(/^bytes=(\d*)-(\d*)$/) // safari needs this for video
  if (range && (range[1] || range[2])) {
    start = range[1] ? Number(range[1]) : Math.max(0, total - Number(range[2]))
    if (range[1] && range[2]) end = Math.min(total, Number(range[2]) + 1)
    if (start >= end) return new Response(null, { status: 416, headers: { ...PRIVATE, 'content-range': `bytes */${total}` } })
    status = 206
    headers.set('content-range', `bytes ${start}-${end - 1}/${total}`)
  }
  headers.set('content-length', String(end - start))
  return new Response(request.method === 'HEAD' ? null : fileStream(env, slug, name, list, start, end), { status, headers })
}

// ---- the rendered draft, at /draft/<slug>. its own attachments are served from the route above
export async function draftPage(env, post) {
  const mine = new Set((await q(env, "SELECT DISTINCT name FROM draft_files WHERE slug = ? AND substr(name, 1, 1) != '.'", post.slug).all().catch((e) => { if (noTable(e)) return { results: [] }; throw e })).results.map((r) => r.name))
  const html = postPage(post, {}, { draft: true }).replace(/ (src|href)="(?:https?:\/\/(?:blog\.)?izie\.top)?\/cdn\/blog\/(\d{4}\/[^"?#]+)"/g, (whole, attr, file) => {
    let name = file
    try { name = decodeURIComponent(file) } catch {}
    return mine.has(name) ? ` ${attr}="/api/drafts/${encodeURIComponent(post.slug)}/files/${file}"` : whole
  })
  return new Response(html, { headers: { ...PRIVATE, 'content-type': 'text/html; charset=utf-8' } })
}

// ---- publishing: the post and the attachments it uses in one commit, then the draft goes. a failure
// anywhere leaves the draft as it was
export async function publishDraft(env, row, post) {
  const { slug } = row
  const bytes = new TextEncoder().encode(serializePost(post))
  const path = `blog/posts/${slug}.md`
  const mine = new Set((await q(env, "SELECT DISTINCT name FROM draft_files WHERE slug = ? AND substr(name, 1, 1) != '.'", slug).all()).results.map((r) => r.name))
  const used = attachmentsIn(post.body)
  const commit = await commitFiles(env, `blog: ${post.title}`, async (head) => {
    const [current, ours] = await Promise.all([fileSha(env, path, head), gitBlobSha(bytes)])
    // never over a post this draft wasn't made from. (identical = it's already published)
    if (current && current !== row.base && current !== ours) throw err(409, `a different post already exists at ${path}`)
    const files = current === ours ? [] : [{ path, bytes }]
    const years = new Map()
    for (const name of used) {
      const [year, file] = name.split('/')
      if (!years.has(year)) years.set(year, await listDir(env, `website/public/cdn/blog/${year}`, head))
      const live = years.get(year).find((f) => f.name === file)
      if (!mine.has(name)) {
        if (!live) throw err(400, `the post links to ${name}, which was never attached`)
        continue
      }
      const data = await readFile(env, slug, name)
      if (!live) files.push({ path: `website/public/cdn/blog/${name}`, bytes: data })
      else if (live.sha !== await gitBlobSha(data)) throw err(409, `a different file called ${name} is already public; attach yours again under another name`)
    }
    return files
  })
  const out = { slug, draft: false, published: true, commit: commit.slice(0, 7), queued: true }
  try {
    if (!await deleteDraft(env, slug, row.rev)) out.warning = 'the draft changed while publishing, so it was kept.'
  } catch {
    out.warning = "published, but the draft couldn't be removed. press publish again to clear it."
  }
  return out
}
