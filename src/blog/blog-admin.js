// Online blog editor + comment moderation for blog.izie.top (routed from worker.js).
// Sign-in is the izie account only (account.izie.top). Drafts stay private in D1 (blog-drafts.js). Published posts
// go to the repo through the GitHub API (blog-github.js); the blog-build workflow builds the pages and archives links
// after each push. Moderation reads D1 directly.
import { ORIGIN, endSession } from './blog-passkeys.js'
import { deleteFile, fileSha, gitBlobSha, listDir, putFile, readText } from './blog-github.js'
import { createDraft, deleteDraft, draftFile, draftPage, freeSlug, getDraft, listDrafts, publishDraft, saveDraftFile, updateDraft } from './blog-drafts.js'
import { currentAccount, endAccountSession, isIzie } from '../account/account.js'
import { COMMENT_SETTINGS, parsePost, serializePost, slugify, tagSlug } from '../../blog/post-format.js'

const POSTS_DIR = 'blog/posts'
const CDN_DIR = 'website/public/cdn/blog'
const MAX_UPLOAD = 25 << 20 // GitHub's contents API takes files up to 100MB; keep uploads small for the editor
const MODES = ['review', 'open', 'off']
const WHO = ['anyone', 'verified']
const STATUSES = ['pending', 'approved', 'hidden']
const SLUG = /^[\p{L}\p{N}-]+$/u

const json = (data, status = 200, extra = {}) => Response.json(data, { status, headers: { 'cache-control': 'no-store', ...extra } })

async function readBody(request, limit = 1 << 20) {
  const bytes = new Uint8Array(await request.arrayBuffer())
  if (bytes.length > limit) throw Object.assign(new Error('too big'), { status: 413 })
  return bytes
}
const readJson = async (request) => JSON.parse(new TextDecoder().decode(await readBody(request)) || '{}')

// state-changing requests must come from our own page (SameSite cookies + Origin + a header a cross-site form can't send)
const sameOrigin = (request) => request.headers.get('origin') === ORIGIN && request.headers.get('x-blog') === '1'

// ---- sign-in: the izie account (account.izie.top, handle "izie") and nobody else. The editor has no passkeys of its own.
// The handle is reserved at signup, so only izie can hold it.
const signedIn = async (request, env) => isIzie(await currentAccount(request, env))

async function handleAuth(request, env, parts) {
  const [step] = parts
  if (step === 'status') {
    const account = await currentAccount(request, env)
    // izie: the izie account itself is signed in (the front page shows the "make post" button only then)
    return json({ signedIn: isIzie(account), izie: isIzie(account), account: account ? { handle: account.handle, admin: isIzie(account) } : null })
  }
  if (step === 'logout' && request.method === 'POST') {
    // signs out of the izie account too, since that also opens the editor
    const headers = new Headers({ 'cache-control': 'no-store' })
    headers.append('set-cookie', await endSession(request, env))
    headers.append('set-cookie', await endAccountSession(request, env))
    return Response.json({ ok: true }, { headers })
  }
  return json({ error: 'not found' }, 404)
}

// ---- posts (source files in blog/posts, commits go to the blog branch)
async function listPostFiles(env) {
  const files = (await listDir(env, POSTS_DIR)).filter((f) => f.name.endsWith('.md'))
  return Promise.all(files.map(async (f) => ({ sha: f.sha, post: parsePost(f.name.slice(0, -3), (await readText(env, f.path)) ?? '') })))
}

const fail = (status, message) => json({ error: message }, status)
const elsewhere = 'this draft changed somewhere else (another tab, or the command line). copy your text, reload, and apply it again.'

async function handlePosts(request, env, parts, url) {
  const slug = parts[0]
  if (!slug && request.method === 'GET') {
    const [files, drafts] = await Promise.all([listPostFiles(env), listDrafts(env)])
    const server = drafts.map((r) => ({ ...parsePost(r.slug, r.text), draft: true, server: true }))
    // a server draft stands in for an older draft file in the repo
    const repo = files.map((f) => f.post).filter((p) => !(p.draft && server.some((s) => s.slug === p.slug)))
    return json([...server, ...repo].map(({ body, ...p }) => p).sort((a, b) => b.date.localeCompare(a.date)))
  }
  if (!SLUG.test(slug || '')) return json({ error: 'bad slug' }, 400)
  const path = `${POSTS_DIR}/${slug}.md`
  const row = slug === 'new' ? null : await getDraft(env, slug)

  if (request.method === 'GET') {
    if (row) return json({ ...parsePost(slug, row.text), draft: true, server: true, rev: row.rev })
    const text = await readText(env, path)
    if (text === null) return json({ error: 'not found' }, 404)
    return json(parsePost(slug, text))
  }

  if (request.method === 'DELETE') {
    if (row) {
      // if it replaced a draft file in the repo, that's the same post, so it goes too
      if (row.base && await fileSha(env, path) === row.base) await deleteFile(env, path, `blog: remove ${slug}`, row.base)
      await deleteDraft(env, slug)
      return json({ ok: true })
    }
    const sha = await fileSha(env, path)
    if (!sha) return json({ error: 'not found' }, 404)
    const commit = await deleteFile(env, path, `blog: remove ${slug}`, sha)
    return json({ ok: true, commit: commit.slice(0, 7) })
  }

  if (request.method !== 'PUT') return json({ error: 'method not allowed' }, 405)
  const data = await readJson(request)
  if (!data.title?.trim()) return fail(400, 'needs a title')
  // the editor sends the rev it loaded; a draft that changed or went since then is not overwritten
  if (row ? data.rev !== row.rev : data.rev) return fail(409, elsewhere)
  const make = (finalSlug, old) => ({
    slug: finalSlug,
    title: data.title.trim(),
    date: data.date || new Date().toISOString().slice(0, 16),
    tags: [...new Set(String(data.tags || '').split(',').map(tagSlug).filter(Boolean))],
    draft: !!data.draft,
    comments: COMMENT_SETTINGS.includes(data.comments) ? data.comments : '',
    // the editor has no description field, so keep the one already there
    description: data.description ?? old?.description ?? '',
    body: data.body || '',
  })

  if (row) {
    const post = make(slug, parsePost(slug, row.text))
    // saved privately first, so nothing is lost if publishing fails
    const rev = await updateDraft(env, slug, serializePost({ ...post, draft: true }), row.rev)
    if (!rev) return fail(409, elsewhere)
    if (post.draft) return json({ slug, draft: true, server: true, rev })
    try {
      return json(await publishDraft(env, { ...row, rev }, post))
    } catch (e) {
      return json({ error: `not published, your draft is saved: ${e.message}`, rev, server: true }, e.status || 502)
    }
  }

  // a new draft: private from the first save, without asking GitHub anything
  if (slug === 'new' && data.draft) {
    const base = slugify(data.title)
    for (let n = 1; n < 50; n++) {
      const finalSlug = await freeSlug(env, url, n > 1 ? `${base}-${n}` : base)
      const rev = finalSlug && await createDraft(env, finalSlug, serializePost(make(finalSlug)))
      if (rev) return json({ slug: finalSlug, draft: true, server: true, rev })
    }
    return fail(409, 'too many posts with that title')
  }

  const existing = await listPostFiles(env)
  let finalSlug = slug
  if (slug === 'new') {
    const taken = new Set([...existing.map((e) => e.post.slug), ...(await listDrafts(env)).map((r) => r.slug)])
    const base = slugify(data.title)
    finalSlug = base
    for (let n = 2; taken.has(finalSlug); n++) finalSlug = `${base}-${n}`
  }
  const old = existing.find((e) => e.post.slug === finalSlug)
  const post = make(finalSlug, old?.post)
  // saving as a draft something that isn't published goes to D1, not the public repo. (ticking draft on a
  // published post still commits it, which takes it off the site; its text is public already)
  if (post.draft && (!old || old.post.draft)) {
    const rev = await createDraft(env, finalSlug, serializePost(post), old?.sha ?? null)
    if (!rev) return fail(409, elsewhere)
    return json({ slug: finalSlug, draft: true, server: true, rev })
  }
  const commit = await putFile(env, `${POSTS_DIR}/${finalSlug}.md`, new TextEncoder().encode(serializePost(post)), `blog: ${post.title}`, old?.sha)
  // links are archived and the pages rebuilt by the blog-build workflow, which runs on this commit
  return json({ slug: finalSlug, draft: post.draft, commit: commit.slice(0, 7), archived: { made: [], failed: [] }, queued: true })
}

// ---- private drafts: the rendered page and attachments. anyone but the owner gets the same 404 as a
// page that doesn't exist, so nothing says which drafts there are
const notFound = () => new Response('not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex, nofollow' } })

async function handleDraftPage(request, env, slug) {
  if (!['GET', 'HEAD'].includes(request.method) || !SLUG.test(slug)) return notFound()
  let text = (await getDraft(env, slug))?.text
  if (!text) {
    // drafts saved in the repo before drafts were private
    text = await readText(env, `${POSTS_DIR}/${slug}.md`)
    if (!text || !parsePost(slug, text).draft) return notFound()
  }
  return draftPage(env, parsePost(slug, text))
}

async function handleDraftFiles(request, env, parts, url) {
  const [slug, files, ...name] = parts
  if (!SLUG.test(slug || '') || files !== 'files') return notFound()
  if (request.method === 'GET' || request.method === 'HEAD') return await draftFile(env, request, slug, name.join('/')) ?? notFound()
  if (request.method !== 'POST' || name.length) return notFound()
  if (!sameOrigin(request)) return json({ error: 'bad origin' }, 403)
  if (!await getDraft(env, slug)) return fail(404, 'save the draft first')
  return json(await saveDraftFile(env, url, slug, url.searchParams.get('name') || 'file', await readBody(request, MAX_UPLOAD)))
}

// ---- uploads (images/files for posts, into website/public/cdn/blog/<year>)
async function handleUpload(request, env, url) {
  const raw = (url.searchParams.get('name') || 'file').split(/[\\/]/).pop().normalize('NFC') || 'file'
  const ext = (raw.match(/\.[^.]*$/)?.[0] || '').toLowerCase().replace(/[^.a-z0-9]/g, '')
  const stem = raw.slice(0, raw.length - (raw.match(/\.[^.]*$/)?.[0].length || 0)).replace(/[^\w.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 80) || 'file'
  const bytes = await readBody(request, MAX_UPLOAD)
  const year = String(new Date().getUTCFullYear())
  const dir = `${CDN_DIR}/${year}`
  const existing = await listDir(env, dir)
  const blob = await gitBlobSha(bytes)
  let name = `${stem}${ext}`
  const same = existing.find((f) => f.name === name)
  if (same && same.sha !== blob) name = `${stem}-${blob.slice(0, 8)}${ext}`
  if (!existing.some((f) => f.name === name)) {
    await putFile(env, `${dir}/${name}`, bytes, `blog: attach ${name}`)
  }
  const href = `/cdn/blog/${year}/${encodeURIComponent(name)}`
  const media = /\.(png|jpe?g|gif|webp|svg|avif|mp4|webm|mov|mp3|ogg|wav|m4a)$/.test(ext)
  return json({ href, name, markdown: media ? `![${stem.replace(/-/g, ' ')}](${href})` : `[${raw}](${href})` })
}

// ---- moderation (D1 direct; the public API in comments.js only reads approved comments)
async function handleModeration(request, env, parts, url) {
  const db = env.COMMENTS
  if (parts[0] === 'mode') {
    if (request.method === 'PUT') {
      const { mode } = await readJson(request)
      if (!MODES.includes(mode)) return json({ error: 'bad mode' }, 400)
      await db.prepare("INSERT INTO settings (key, value) VALUES ('mode', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(mode).run()
    }
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'mode'").first('value')
    return json({ mode: row ?? 'review' })
  }
  if (parts[0] === 'who') {
    if (request.method === 'PUT') {
      const { who } = await readJson(request)
      if (!WHO.includes(who)) return json({ error: 'bad setting' }, 400)
      await db.prepare("INSERT INTO settings (key, value) VALUES ('who', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(who).run()
    }
    return json({ who: (await db.prepare("SELECT value FROM settings WHERE key = 'who'").first('value')) ?? 'anyone' })
  }
  if (parts[0] === 'comments' && !parts[1] && request.method === 'GET') {
    // newest first; includes the private email, so this is only ever served to a signed-in session
    const status = url.searchParams.get('status')
    const filter = STATUSES.includes(status) ? 'WHERE status = ?' : ''
    const q = db.prepare(`SELECT c.id, c.post, c.parent, c.name, c.site, c.email, c.body, c.status, c.created, a.handle AS account FROM comments c LEFT JOIN accounts a ON a.id = c.account_id ${filter.replace('status', 'c.status')} ORDER BY c.created DESC LIMIT 200`)
    const { results } = await (filter ? q.bind(status) : q).all()
    return json(results)
  }
  const id = Number(parts[1])
  if (parts[0] === 'comments' && Number.isSafeInteger(id)) {
    if (request.method === 'PUT') {
      const { status } = await readJson(request)
      if (!STATUSES.includes(status)) return json({ error: 'bad status' }, 400)
      await db.prepare('UPDATE comments SET status = ? WHERE id = ?').bind(status, id).run()
      return json({ ok: true })
    }
    if (request.method === 'DELETE') {
      await db.prepare('DELETE FROM comments WHERE id = ?').bind(id).run()
      return json({ ok: true })
    }
  }
  return json({ error: 'not found' }, 404)
}

// ---- entry point
const PROTECTED = ['posts', 'upload', 'publish', 'git', 'moderation']

export async function handleBlogAdmin(request, env, url) {
  const p = url.pathname
  if (p === '/admin') return Response.redirect(`${url.origin}/admin/`, 301)
  if (p === '/admin/' || p.startsWith('/admin/')) {
    // the editor page itself is public static HTML; everything it does goes through the signed-in API below
    const asset = p === '/admin/' ? '' : p.slice('/admin/'.length)
    if (asset.includes('..')) return json({ error: 'not found' }, 404)
    // the static server serves a folder's index at its trailing-slash path (asking for index.html redirects there)
    return env.ASSETS.fetch(new Request(new URL(`/__admin/blog/${asset}`, url), request))
  }
  if (p.startsWith('/api/auth/')) {
    if (request.method !== 'GET' && !sameOrigin(request)) return json({ error: 'bad origin' }, 403)
    try {
      return await handleAuth(request, env, p.slice('/api/auth/'.length).split('/'))
    } catch (e) {
      return json({ error: e.message || 'sign-in failed' }, 400)
    }
  }

  const [, first, head, ...rest] = p.split('/')
  if (first === 'draft' || (first === 'api' && head === 'drafts')) {
    if (!(await signedIn(request, env))) return notFound()
    try {
      if (first === 'api') return await handleDraftFiles(request, env, rest, url)
      let slug = ''
      try { slug = decodeURIComponent(head || '') } catch {}
      return rest.join('') ? notFound() : await handleDraftPage(request, env, slug)
    } catch (e) {
      return json({ error: e.message || 'failed' }, e.status || 500)
    }
  }
  if (!PROTECTED.includes(head)) return json({ error: 'not found' }, 404)
  if (!(await signedIn(request, env))) return json({ error: 'sign in with the izie account first' }, 401)
  if (request.method !== 'GET' && !sameOrigin(request)) return json({ error: 'bad origin' }, 403)

  try {
    if (head === 'posts') return await handlePosts(request, env, rest, url)
    if (head === 'upload' && request.method === 'POST') return await handleUpload(request, env, url)
    if (head === 'git') return json({ branch: env.BLOG_BRANCH || 'main' })
    if (head === 'publish' && request.method === 'POST') {
      // saving already commits; the blog-build workflow does the rest after it lands on main
      return json({ nothing: true, branch: env.BLOG_BRANCH || 'main' })
    }
    if (head === 'moderation') return await handleModeration(request, env, rest, url)
    return json({ error: 'method not allowed' }, 405)
  } catch (e) {
    return json({ error: e.message || 'failed' }, e.status || 500)
  }
}

export const BLOG_ADMIN_PATHS = (pathname) => pathname === '/admin' || pathname.startsWith('/admin/') || pathname.startsWith('/api/auth/')
  || pathname.startsWith('/draft/') || pathname.startsWith('/api/drafts/')
  || PROTECTED.some((h) => pathname === `/api/${h}` || pathname.startsWith(`/api/${h}/`))
