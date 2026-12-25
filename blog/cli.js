// Command line tool for the blog, for people and coding agents:  node blog/cli.js help
//
// Drafts live privately on the server (the D1 database, see drafts-remote.js), shared with the online
// editor. With --offline they live in blog/drafts/ (gitignored) instead. Either way nothing about them
// reaches the public repo or the site until `publish --yes` moves them into blog/posts and the cdn.
import http from 'node:http'
import { constants } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { build } from './build.js'
import { createDraft, deleteDraft, getDraft, listDrafts, listFiles, readDraftFile, updateDraft, writeDraftFile, MAX_FILE } from './drafts-remote.js'
import { commitAndPush, git, pending } from './git.js'
import { attachmentsIn, decode, linksIn, localPath } from './links.js'
import { render } from './markdown.js'
import {
  CDN, COMMENT_SETTINGS, DRAFTS, POSTS, PUBLIC, REPO, SITE, attachmentLink, attachmentName, deletePost, frontMatter,
  getPost, listPosts, parsePost, savePost, serializePost, slugify, tagSlug,
} from './store.js'

// post dates have no zone and CI builds in UTC, so build the same way here (otherwise feed.xml churns)
process.env.TZ = 'UTC'

const HELP = `blog cli: write, preview and publish posts on blog.izie.top

  node blog/cli.js <command> [options]        add --json to any command for machine-readable output

Posts start as DRAFTS. Drafts and their attachments are private: they're stored in the izie-blog D1
database (reached with your wrangler login), where the online editor sees them too, and the owner can
read one at https://blog.izie.top/draft/<slug>. They are not in the public repo or on the site.
Nothing is committed or pushed except by publish, unpublish and delete with --yes. Get the owner's
explicit OK before using --yes.

  --offline   don't talk to the server: drafts live in blog/drafts/ (gitignored, this machine only).
              Move one to the server later with: upload <slug>

commands
  list [--drafts|--published]     every post: slug, status, where it is, date, tags, title
  show <slug>                     one post: front matter and body (and remembers which version you read)
  new --title T --file F          create a draft (alias: draft). F is a markdown file, or - for stdin.
      [--tags a,b] [--description D] [--date 2026-01-31T12:00] [--comments on|locked|off] [--slug s]
      F may start with front matter (title, tags, description, date, comments); options win over it,
      and then --title is not needed. Fails if the slug is taken.
  edit <slug> [--file F] [--title T] [--tags a,b] [--description D] [--date d] [--comments c]
      changes only what you pass. --file replaces the body (plus any front matter keys it has).
      --tags "" or --description "" clears; --comments default follows the blog-wide setting.
      On a server draft, --file needs you to have read it (show) since it last changed, or it
      stops with a conflict. --rev R (from show --json) says which version your text is based on.
  attach <slug> <files...> [--alt "what the picture shows"]
      stores files with the post and prints the markdown to paste into the body. It does not edit
      the body. Repeat --alt once per file, in order. 25MB per file.
  check <slug>                    missing images and files, missing alt text, broken local links
  preview <slug> [--serve] [--port N]
      builds the post as it would look, into blog/drafts/.preview/. --serve also serves it on
      127.0.0.1, prints the URL and keeps running until killed (run it in the background).
  upload <slug>                   move a local (--offline) draft and its attachments to the server
  publish <slug> [--yes]          without --yes: only prints what would happen. With it: puts the
      post and the attachments it uses into place, builds, commits the blog's files and pushes
      (GitHub deploys main), then removes the server draft. On a published post it sends your
      edits. --force ignores check errors.
  unpublish <slug> [--yes]        takes a post off the site and makes it a draft again.
      (What was pushed stays readable in the public git history.)
  delete <slug> [--yes]           removes a draft or post. A copy goes to blog/drafts/.trash/.
  help

  --allow-branch   let publish/unpublish/delete run on a branch other than main (it won't deploy)

markdown: # headings become h2 (the title is the h1), [:text](#Heading) is a Nutshell expander,
![alt](/cdn/blog/<year>/x.png) images. Raw HTML is escaped.

exit codes: 0 done, 1 error (or check found errors), 2 not done because --yes is missing`

const fail = (message, extra) => { throw Object.assign(new Error(message), extra) }
const rel = (p) => path.relative(REPO, p)
const exists = (p) => stat(p).then(() => true, () => false)
const now = () => new Date().toISOString().slice(0, 16)

// ---- finding posts
function checkSlug(slug) {
  if (!slug) fail('which post? give its slug (see: list)')
  if (!/^[\p{L}\p{N}-]+$/u.test(slug)) fail(`bad slug "${slug}": letters, numbers and dashes only`)
  return slug
}
const tryGet = (slug, dir) => getPost(slug, dir).catch((e) => { if (e.code === 'ENOENT') return null; throw e })
const draftUrl = (slug) => `https://blog.izie.top/draft/${encodeURIComponent(slug)}`
const fromRow = (row) => ({ ...parsePost(row.slug, row.text), draft: true })
const blobId = (file) => git('hash-object', rel(file))
// a server draft that is already in the repo as a post: a publish whose last step didn't happen
const samePost = (draft, post) => serializePost({ ...draft, draft: false }) === serializePost(post)

const conflict = (slug) => fail(`conflict: "${slug}" changed on the server (online editor or another machine) since you read it. Nothing was saved. Run: node blog/cli.js show ${slug}, apply your changes to that text, and edit again.`, { conflict: true })

// { post, where: 'server' | 'local' | 'repo', draft, row, leftover }
async function find(slug, opts) {
  checkSlug(slug)
  const [local, repo, row] = await Promise.all([tryGet(slug, DRAFTS), tryGet(slug, POSTS), opts.offline ? null : getDraft(slug)])
  if (local && (repo || row)) {
    fail(`"${slug}" is both a local draft (${rel(path.join(DRAFTS, `${slug}.md`))}) and ${row ? 'a server draft' : `in ${rel(POSTS)}`}. Rename the local file${row ? ', or use --offline to work on it' : ''}.`)
  }
  if (row) {
    const post = fromRow(row)
    if (repo && !repo.draft) {
      if (samePost(post, repo)) return { post: repo, where: 'repo', draft: false, leftover: row }
      fail(`"${slug}" is both a published post and a different server draft. Open the draft in the online editor and delete it, or move its text into the post.`)
    }
    // the server draft replaces an editor draft in blog/posts, as long as that file hasn't moved on
    if (repo && row.base !== await blobId(path.join(POSTS, `${slug}.md`))) {
      fail(`"${slug}" has a server draft and a different draft in ${rel(POSTS)}. Is this checkout up to date (git pull)?`)
    }
    return { post, where: 'server', draft: true, row }
  }
  if (local) return { post: { ...local, draft: true }, where: 'local', draft: true }
  if (repo) return { post: repo, where: 'repo', draft: repo.draft }
  return fail(`no post called "${slug}" (see: list)`)
}

async function everyPost(opts) {
  const server = opts.offline ? [] : (await listDrafts()).map((r) => ({ ...fromRow(r), where: 'server' }))
  const local = (await listPosts(DRAFTS)).map((p) => ({ ...p, draft: true, where: 'local' }))
  const repo = (await listPosts(POSTS)).map((p) => ({ ...p, where: 'repo' }))
  const shadowed = (p) => p.where === 'repo' && p.draft && server.some((s) => s.slug === p.slug)
  const done = (s) => s.where === 'server' && repo.some((p) => p.slug === s.slug && !p.draft && samePost(s, p))
  return [...server, ...local, ...repo].filter((p) => !shadowed(p) && !done(p))
}

const summary = ({ body, ...p }) => ({ ...p, status: p.draft ? 'draft' : 'published' })

// ---- files
// local drafts keep attachments in blog/drafts/files; server drafts are downloaded into the cache
const CACHE = path.join(DRAFTS, '.cache')
const staged = (slug) => path.join(DRAFTS, 'files', slug)
const cached = (slug) => path.join(CACHE, 'files', slug)
const published = (file) => path.join(CDN, 'blog', file)

async function filesUnder(dir) {
  const out = []
  for (const year of await readdir(dir).catch(() => [])) {
    for (const name of await readdir(path.join(dir, year)).catch(() => [])) out.push(`${year}/${name}`)
  }
  return out
}

// names are stored as <year>/<filename>; anything else (it would be a path on this machine) is refused
const safeName = (n) => /^\d{4}\/[\w.-]+$/.test(n) && !n.includes('/.')

async function download(slug) {
  await prepareDrafts()
  await rm(cached(slug), { recursive: true, force: true })
  const names = (await listFiles(slug)).map((f) => f.name).filter(safeName)
  for (const name of names) {
    const to = path.join(cached(slug), name)
    await mkdir(path.dirname(to), { recursive: true })
    await writeFile(to, await readDraftFile(slug, name))
  }
  return names
}

// the version of each server draft this machine last read, to catch overwriting someone else's save
const REVS = path.join(CACHE, 'revs.json')
const revs = async () => { try { return JSON.parse(await readFile(REVS, 'utf8')) } catch { return {} } }
async function remember(slug, rev) {
  await prepareDrafts()
  await mkdir(CACHE, { recursive: true })
  await writeFile(REVS, JSON.stringify({ ...await revs(), [slug]: rev }))
}

// like stat, but case sensitive (the server is, macOS isn't) and unable to leave root
async function onDisk(root, file) {
  let dir = root
  for (const part of file.split('/').filter(Boolean)) {
    if (part === '..' || !(await readdir(dir).catch(() => [])).includes(part)) return false
    dir = path.join(dir, part)
  }
  return true
}

async function check(found) {
  const { post, where } = found
  const own = where === 'server' ? (await listFiles(post.slug)).map((f) => f.name)
    : where === 'local' ? await filesUnder(staged(post.slug)) : []
  const problems = []
  const add = (level, type, url, message) => problems.push({ level, type, url, message })
  const live = [...(await listPosts(POSTS)).filter((p) => !p.draft && p.slug !== post.slug), post]
  const anchor = (s) => decode(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')
  const headings = new Set([...render(post.body).matchAll(/<h[2-6] id="([^"]*)"/g)].map((m) => unescape(m[1])).concat('comments'))

  for (const { tag, url, alt } of linksIn(post.body)) {
    const media = tag !== 'a'
    if (tag === 'img' && !alt.trim()) add('warning', 'missing-alt', url, `image has no alt text: ${url}`)
    const missing = (why) => add('error', media ? 'missing-file' : 'broken-link', url, `${why}: ${url}`)
    if (url.startsWith('#')) { if (!headings.has(anchor(url.slice(1)))) missing('no heading with this name in the post'); continue }
    const p = localPath(url)
    if (p === null) {
      if (!/^([a-z][\w+.-]*:|\/\/)/i.test(url)) missing('relative link; use a path starting with /')
      continue
    }
    let m
    if (p === '/' || p === '/feed.xml' || p.startsWith('/admin/')) continue
    if ((m = p.match(/^\/post\/([^/]+)\/?$/))) {
      if (!live.some((x) => x.slug === m[1])) missing('no published post at this address')
    } else if ((m = p.match(/^\/tag\/([^/]+)\/?$/))) {
      if (!live.some((x) => x.tags.includes(m[1]))) missing('no published post has this tag')
    } else if ((m = p.match(/^\/cdn\/blog\/(\d{4}\/[^/]+)$/)) && own.includes(m[1])) {
      continue
    } else if (p.startsWith('/cdn/') || p === '/favicon.svg') {
      if (!await onDisk(PUBLIC, p)) missing('file not found')
    } else if (!await onDisk(SITE, p)) missing('nothing at this address')
  }
  return problems
}

// ---- writing and editing
async function readInput(file) {
  if (file !== '-') return readFile(path.resolve(file), 'utf8').catch((e) => fail(`can't read ${file}: ${e.code || e.message}`))
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

const FIELDS = ['title', 'tags', 'description', 'date', 'comments']

// the fields to set, from the input file's front matter and then the options
async function changes(opts) {
  const input = opts.file === undefined ? null : frontMatter(await readInput(opts.file))
  const meta = input?.meta ?? {}
  const unknown = Object.keys(meta).filter((k) => ![...FIELDS, 'draft'].includes(k))
  if (unknown.length) fail(`unsupported front matter: ${unknown.join(', ')} (supported: ${FIELDS.join(', ')})`)
  const set = {}
  for (const k of FIELDS) {
    const v = opts[k] ?? meta[k]
    if (v !== undefined) set[k] = String(v).replace(/[\r\n]+/g, ' ').trim()
  }
  if (set.title === '') fail('the title can\'t be empty')
  if (set.tags !== undefined) set.tags = [...new Set(set.tags.split(',').map(tagSlug).filter(Boolean))]
  if (set.date !== undefined && !(/^\d{4}-\d\d-\d\d(T\d\d:\d\d)?$/.test(set.date) && !Number.isNaN(Date.parse(set.date)))) {
    fail(`bad date "${set.date}": use 2026-01-31 or 2026-01-31T12:00 (UTC)`)
  }
  // the editor's date field needs a time
  if (set.date?.length === 10) set.date += 'T00:00'
  if (set.comments === 'default') set.comments = ''
  if (set.comments && !COMMENT_SETTINGS.includes(set.comments)) fail(`bad comments setting: ${COMMENT_SETTINGS.join(', ')} or default`)
  if (input) set.body = input.body
  return set
}

async function prepareDrafts() {
  await mkdir(DRAFTS, { recursive: true })
  // a second lock on top of the repo's .gitignore, for checkouts of branches that don't have that line
  await writeFile(path.join(DRAFTS, '.gitignore'), '*\n', { flag: 'wx' }).catch((e) => { if (e.code !== 'EEXIST') throw e })
}

async function create(opts) {
  if (opts.file === undefined) fail('give the body with --file <markdown file>, or --file - to read stdin')
  const set = await changes(opts)
  if (!set.title) fail('needs a title (--title, or "title:" in the file\'s front matter)')
  const slug = checkSlug(opts.slug ?? slugify(set.title))
  const taken = (await everyPost(opts)).find((p) => p.slug.toLowerCase() === slug.toLowerCase())
  if (taken) fail(`"${slug}" already exists (${taken.draft ? 'draft' : 'published'}). Change it with: edit ${taken.slug}, or pick another with --slug`)
  const post = { slug, date: now(), tags: [], description: '', comments: '', body: '', ...set, draft: true }
  await prepareDrafts()
  if (opts.offline) {
    await savePost(post, DRAFTS, 'wx')
    return { post: summary({ ...post, where: 'local' }), file: rel(path.join(DRAFTS, `${slug}.md`)) }
  }
  const rev = await createDraft(slug, serializePost(post))
  if (!rev) fail(`"${slug}" already exists on the server`)
  await remember(slug, rev)
  return { post: summary({ ...post, where: 'server' }), rev, url: draftUrl(slug) }
}

async function edit(slug, opts) {
  const found = await find(slug, opts)
  if (found.where === 'server') return editServer(slug, opts, found)
  const set = await changes(opts)
  if (!Object.keys(set).length) fail('nothing to change: pass --file, --title, --tags, --description, --date or --comments')
  const post = { ...found.post, ...set }
  const dir = found.where === 'local' ? DRAFTS : POSTS
  await savePost(post, dir)
  return {
    post: summary({ ...post, where: found.where }),
    file: rel(path.join(dir, `${slug}.md`)),
    changed: Object.keys(set),
    ...(found.draft ? {} : { note: `saved locally only; the site changes after: publish ${slug} --yes` }),
  }
}

async function editServer(slug, opts, { post: old, row }) {
  const set = await changes(opts)
  if (!Object.keys(set).length) fail('nothing to change: pass --file, --title, --tags, --description, --date or --comments')
  const seen = (await revs())[slug]
  // replacing the body is only safe if it was written from the current text
  if (opts.file !== undefined) {
    const base = opts.rev ?? seen
    if (!base) fail(`read it before replacing its text: node blog/cli.js show ${slug}`)
    if (base !== row.rev) conflict(slug)
  } else if (opts.rev && opts.rev !== row.rev) conflict(slug)
  const post = { ...old, ...set, draft: true }
  const rev = await updateDraft(slug, serializePost(post), row.rev) ?? conflict(slug)
  // a field-only edit must not count as having read text that changed elsewhere
  if (opts.file !== undefined || seen === row.rev) await remember(slug, rev)
  return { post: summary({ ...post, where: 'server' }), rev, changed: Object.keys(set), url: draftUrl(slug) }
}

async function attach(slug, files, opts) {
  const { where } = await find(slug, opts)
  if (!files.length) fail('which files? attach <slug> <files...>')
  // read them all first, so one bad path doesn't leave half of them attached
  const inputs = await Promise.all(files.map(async (f) => ({
    from: f,
    buf: await readFile(path.resolve(f)).catch((e) => fail(`can't read ${f}: ${e.code || e.message}`)),
  })))
  const big = inputs.find((i) => i.buf.length > MAX_FILE)
  if (big) fail(`${big.from} is over ${MAX_FILE >> 20}MB`)
  if (where === 'local') await prepareDrafts()
  const year = String(new Date().getUTCFullYear())
  const alts = opts.alt ?? []
  // names other server drafts are using, so two drafts can't publish over each other
  const server = opts.offline ? [] : await listFiles()
  const out = []
  for (const [i, { from, buf }] of inputs.entries()) {
    const pub = path.join(CDN, 'blog', year)
    const local = (await readdir(path.join(DRAFTS, 'files')).catch(() => [])).map((s) => path.join(staged(s), year))
    const taken = []
    for (const f of server) {
      if (!f.name.startsWith(`${year}/`)) continue
      const same = f.slug === slug && f.size === buf.length && (await readDraftFile(slug, f.name)).equals(buf)
      if (!same) taken.push(f.name.slice(year.length + 1))
    }
    const file = await attachmentName(from, buf, [pub, ...local], taken)
    // already public under this name with these bytes: nothing to copy
    const already = await onDisk(pub, file.name)
    const link = attachmentLink(year, file, alts[i] ?? (alts.length === 1 ? alts[0] : undefined))
    const name = `${year}/${file.name}`
    let stored = rel(published(name))
    if (!already && where === 'server') {
      await writeDraftFile(slug, name, buf)
      server.push({ slug, name, size: buf.length })
      stored = `server draft ${slug}: ${name}`
    } else if (!already) {
      const dir = where === 'local' ? path.join(staged(slug), year) : pub
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, file.name), buf)
      stored = rel(path.join(dir, file.name))
    }
    out.push({ from, file: stored, private: (where === 'local' || where === 'server') && !already, ...link })
  }
  return { attached: out }
}

// ---- preview
async function preview(slug, opts) {
  const { post, where } = await find(slug, opts)
  const out = path.join(DRAFTS, '.preview', slug)
  await prepareDrafts()
  await mkdir(out, { recursive: true })
  if (where === 'server') await download(slug)
  const others = (await listPosts(POSTS)).filter((p) => p.slug !== slug)
  const posts = [...others, { ...post, draft: false }].sort((a, b) => b.date.localeCompare(a.date))
  await build({ out, posts })
  return { where, out, file: path.join(out, 'post', slug, 'index.html'), files: where === 'server' ? cached(slug) : staged(slug) }
}

// ---- upload a local draft to the server
async function upload(slug) {
  checkSlug(slug)
  const local = await tryGet(slug, DRAFTS) ?? fail(`no local draft called "${slug}" (see: list --offline)`)
  if (await tryGet(slug, POSTS)) fail(`there is already a "${slug}" in ${rel(POSTS)}. Rename the local draft's file first.`)
  const content = serializePost({ ...local, draft: true })
  const files = []
  for (const name of await filesUnder(staged(slug))) {
    const buf = await readFile(path.join(staged(slug), name))
    if (!safeName(name)) fail(`can't upload a file called ${name}; rename it and update the link`)
    if (buf.length > MAX_FILE) fail(`${name} is over ${MAX_FILE >> 20}MB`)
    if (await exists(published(name)) && !(await readFile(published(name))).equals(buf)) fail(`a different file is already public at ${rel(published(name))}. Rename yours and update the link.`)
    files.push({ name, buf })
  }
  // a half finished upload of the same text is carried on; anything else is left alone
  let row = await getDraft(slug)
  if (row && row.text !== content) fail(`the server already has a different draft called "${slug}". Rename the local draft's file first.`)
  const rev = row?.rev ?? await createDraft(slug, content) ?? fail(`"${slug}" already exists on the server`)
  for (const { name, buf } of files) {
    await writeDraftFile(slug, name, buf)
    if (!(await readDraftFile(slug, name)).equals(buf)) fail(`${name} didn't arrive intact; the local draft is untouched, run upload again`)
  }
  row = await getDraft(slug)
  if (row?.text !== content) fail(`the server text doesn't match; the local draft is untouched`)
  await remember(slug, rev)
  // only now does the local copy move out of the way
  const trash = path.join(DRAFTS, '.trash', `${slug}-uploaded-${Date.now()}`)
  await mkdir(trash, { recursive: true })
  await rename(path.join(DRAFTS, `${slug}.md`), path.join(trash, `${slug}.md`))
  if (await exists(staged(slug))) await rename(staged(slug), path.join(trash, 'files'))
  return { slug, uploaded: files.map((f) => f.name), url: draftUrl(slug), localCopyMovedTo: rel(trash) }
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.xml': 'application/xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.pdf': 'application/pdf', '.woff2': 'font/woff2',
}

// the preview pages, the post's private attachments, then the real site and shared cdn
async function serve(slug, out, files, port) {
  const server = http.createServer(async (req, res) => {
    // drafts are private: only answer to our own address (no dns rebinding)
    const { port } = server.address()
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) { res.writeHead(403); return res.end() }
    const p = decode(new URL(req.url, 'http://x').pathname)
    const roots = [[out, p]]
    if (p.startsWith('/cdn/blog/')) roots.push([files, p.slice('/cdn/blog/'.length)])
    roots.push([SITE, p])
    if (p.startsWith('/cdn/') || p === '/favicon.svg') roots.push([PUBLIC, p])
    for (const [root, file] of roots) {
      let full = path.join(root, file)
      if (full !== root && !full.startsWith(root + path.sep)) continue
      try {
        if ((await stat(full)).isDirectory()) full = path.join(full, 'index.html')
        const body = await readFile(full)
        res.writeHead(200, { 'content-type': TYPES[path.extname(full).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' })
        return res.end(body)
      } catch {}
    }
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve))
  return `http://127.0.0.1:${server.address().port}/post/${encodeURIComponent(slug)}/`
}

// ---- publish, unpublish, delete
async function checkBranch(opts) {
  const branch = await git('branch', '--show-current')
  const main = process.env.BLOG_BRANCH || 'main'
  if (branch !== main && !opts['allow-branch']) {
    fail(`on branch "${branch || '(detached)'}", but only ${main} deploys. Switch to ${main}, or pass --allow-branch to commit and push this branch anyway.`)
  }
  return branch
}

// editor-made drafts and their files that were never committed: don't let them ride along
async function heldBack(current) {
  const posts = await listPosts(POSTS)
  const used = new Set(posts.filter((p) => !p.draft).flatMap((p) => attachmentsIn(p.body)))
  const out = []
  const isNew = async (file) => !await git('cat-file', '-e', `HEAD:${file}`).then(() => true, () => false)
  for (const p of posts) {
    if (!p.draft || p.slug === current || !await isNew(rel(path.join(POSTS, `${p.slug}.md`)))) continue
    out.push(rel(path.join(POSTS, `${p.slug}.md`)))
    for (const f of attachmentsIn(p.body)) if (!used.has(f) && await isNew(rel(published(f)))) out.push(rel(published(f)))
  }
  return out
}

const copy = async (from, to) => {
  await mkdir(path.dirname(to), { recursive: true })
  await copyFile(from, to, constants.COPYFILE_EXCL)
}
const dropEmpty = async (slug) => {
  for (const year of await readdir(staged(slug)).catch(() => [])) await rmdir(path.join(staged(slug), year)).catch(() => {})
  await rmdir(staged(slug)).catch(() => {})
}

// makes the changes, builds, commits and pushes. if it fails before the commit exists, undo runs
async function ship(message, exclude, apply, undo) {
  try {
    await apply()
    await build()
    return await commitAndPush(message, { exclude })
  } catch (e) {
    if (e.committed) fail(`${e.message}\nThe commit is kept. Once the problem is fixed (often: git pull --rebase), push it with: git push origin HEAD\n(for a server draft, run publish again afterwards: that removes the draft, which is kept until then)`, { committed: true })
    await undo()
    await build()
    throw e
  }
}

const notYet = (command, slug, plan) => ({ exitCode: 2, ok: false, dryRun: true, slug, plan, next: `nothing was changed. With the owner's OK: node blog/cli.js ${command} ${slug} --yes` })

// the server draft goes only after what it became is safely pushed
async function dropServerDraft(slug, row, warnings) {
  try {
    if (!await deleteDraft(slug, row.rev)) warnings.push('the server draft changed while publishing, so it was kept: check it in the online editor')
  } catch (e) {
    warnings.push(`published, but the server draft couldn't be removed (run publish ${slug} --yes again): ${e.message}`)
  }
}

async function publish(slug, opts) {
  const found = await find(slug, opts)
  const { post, where, draft, row, leftover } = found
  const branch = await checkBranch(opts)
  const problems = await check(found)
  const errors = problems.filter((p) => p.level === 'error')

  // attachments come from the draft's private folder into the public one
  const from = where === 'server' ? cached(slug) : staged(slug)
  const moves = [], unused = []
  if (where === 'local' || where === 'server') {
    if (where === 'server') await download(slug)
    const used = attachmentsIn(post.body)
    for (const f of await filesUnder(from)) {
      if (!used.includes(f)) { unused.push(f); continue }
      const to = published(f)
      if (await exists(to)) {
        if (!(await readFile(to)).equals(await readFile(path.join(from, f)))) fail(`a different file is already public at ${rel(to)}. Attach yours again (it gets a new name) and update the link.`)
      } else moves.push({ from: path.join(from, f), to })
    }
  }
  if (errors.length && !opts.force) fail(`not publishing, check found:\n  ${errors.map((e) => e.message).join('\n  ')}\nFix these, or pass --force.`, { problems })

  const exclude = await heldBack(slug)
  const { files, unpushed } = await pending({ exclude })
  const warnings = problems.map((p) => p.message)
  if (unused.length) warnings.push(`attached but not used in the body, not published: ${unused.join(', ')}`)
  if (exclude.length) warnings.push(`other uncommitted drafts are left out: ${exclude.join(', ')}`)
  const plan = {
    title: post.title,
    date: post.date,
    status: draft ? `${where === 'repo' ? '' : `${where} `}draft -> published` : 'published (sending edits)',
    url: `https://blog.izie.top/post/${slug}/`,
    branch,
    makesPublic: [
      ...(draft ? [rel(path.join(POSTS, `${slug}.md`))] : []),
      ...moves.map((m) => rel(m.to)),
    ],
    alsoCommits: files,
    alsoPushes: unpushed,
    then: `rebuild the pages, commit the blog's files, push${row || leftover ? ', remove the server draft' : ''}`,
    warnings,
  }
  if (!opts.yes) return notYet('publish', slug, plan)

  const source = path.join(POSTS, `${slug}.md`)
  const before = await readFile(source, 'utf8').catch(() => null)
  const copied = []
  let wrote = false
  const result = await ship(`blog: ${post.title}`, exclude, async () => {
    for (const m of moves) { await copy(m.from, m.to); copied.push(m.to) }
    await savePost({ ...post, draft: false }, POSTS, before === null ? 'wx' : 'w')
    wrote = true
  }, async () => {
    for (const f of copied) await rm(f, { force: true })
    if (before !== null) await writeFile(source, before)
    else if (wrote) await rm(source, { force: true })
  }).catch(async (e) => {
    if (e.committed && where === 'local') await forgetDraft(slug, moves)
    throw e
  })
  if (where === 'local') await forgetDraft(slug, moves)
  if (row || leftover) await dropServerDraft(slug, row ?? leftover, warnings)
  if (where === 'server') {
    // unused files would go with the draft: keep a copy
    if (unused.length) {
      const keep = path.join(DRAFTS, '.trash', `${slug}-unused-${Date.now()}`)
      for (const f of unused) await copy(path.join(from, f), path.join(keep, f))
      warnings.push(`copies of the unused files are in ${rel(keep)}`)
    }
    await rm(from, { recursive: true, force: true })
    await rm(path.join(DRAFTS, '.preview', slug), { recursive: true, force: true })
  }
  return { slug, url: plan.url, ...result, warnings }
}

// once a local draft is committed, its private copy goes
async function forgetDraft(slug, moves) {
  await rm(path.join(DRAFTS, `${slug}.md`), { force: true })
  for (const m of moves) await rm(m.from, { force: true })
  await dropEmpty(slug)
  await rm(path.join(DRAFTS, '.preview', slug), { recursive: true, force: true })
}

async function unpublish(slug, opts) {
  const { post, draft, leftover } = await find(slug, opts)
  if (draft) fail(`"${slug}" is already a draft`)
  if (leftover) fail(`"${slug}" still has its server draft from publishing. Finish with: publish ${slug} --yes`)
  const branch = await checkBranch(opts)
  // attachments only this post uses come down with it
  const shared = new Set((await everyPost(opts)).filter((p) => p.slug !== slug).flatMap((p) => attachmentsIn(p.body)))
  const files = []
  for (const f of attachmentsIn(post.body)) if (!shared.has(f) && await exists(published(f))) files.push(f)
  const exclude = await heldBack(slug)
  const now = await pending({ exclude })
  const warnings = ['anything already pushed stays readable in the public git history, and archived copies of its links stay up']
  const plan = {
    title: post.title, branch,
    removes: [rel(path.join(POSTS, `${slug}.md`)), ...files.map((f) => rel(published(f)))],
    becomes: opts.offline ? rel(path.join(DRAFTS, `${slug}.md`)) : `server draft ${slug}`,
    alsoCommits: now.files, alsoPushes: now.unpushed,
    then: 'rebuild the pages, commit the blog\'s files, push',
    warnings,
  }
  if (!opts.yes) return notYet('unpublish', slug, plan)

  const source = path.join(POSTS, `${slug}.md`)
  const before = await readFile(source, 'utf8')
  const content = serializePost({ ...post, draft: true })
  await prepareDrafts()
  const kept = []
  let rev = null
  const result = await ship(`blog: unpublish ${slug}`, exclude, async () => {
    // the private copy is complete before anything public is removed
    if (opts.offline) {
      for (const f of files) {
        const to = path.join(staged(slug), f)
        if (!await exists(to)) await copy(published(f), to)
        kept.push(f)
      }
      await savePost({ ...post, draft: true }, DRAFTS, 'wx')
    } else {
      rev = await createDraft(slug, content) ?? fail(`the server already has a draft called "${slug}"`)
      for (const f of files) await writeDraftFile(slug, f, await readFile(published(f)))
      kept.push(...files)
    }
    await deletePost(slug)
    for (const f of kept) await rm(published(f))
  }, async () => {
    for (const f of kept) {
      if (await exists(published(f))) continue
      if (opts.offline) await copy(path.join(staged(slug), f), published(f))
      else await writeFile(published(f), await readDraftFile(slug, f))
    }
    await writeFile(source, before)
    if (rev) await deleteDraft(slug, rev)
    else if (opts.offline) {
      await rm(path.join(DRAFTS, `${slug}.md`), { force: true })
      for (const f of kept) await rm(path.join(staged(slug), f), { force: true })
      await dropEmpty(slug)
    }
  })
  if (rev) await remember(slug, rev)
  return { slug, draft: plan.becomes, ...(rev ? { url: draftUrl(slug) } : {}), ...result, warnings }
}

async function remove(slug, opts) {
  const { post, where, draft, row, leftover } = await find(slug, opts)
  const trash = path.join(DRAFTS, '.trash', `${slug}-${Date.now()}`)
  const source = path.join(where === 'local' ? DRAFTS : POSTS, `${slug}.md`)
  // only a file git already has needs a commit; anything else just goes
  const committed = where === 'repo' && await git('cat-file', '-e', `HEAD:${rel(source)}`).then(() => true, () => false)
  const branch = committed ? await checkBranch(opts) : null
  const exclude = committed ? await heldBack(slug) : []
  const now = committed ? await pending({ exclude }) : null
  const kept = where === 'repo' ? attachmentsIn(post.body).map((f) => rel(published(f))) : []
  const warnings = kept.length ? [`attachments stay where they are: ${kept.join(', ')}`] : []
  if (row?.base) warnings.push(`only the server draft goes; the older copy in ${rel(POSTS)} stays (delete again to remove it)`)
  const plan = {
    title: post.title, status: draft ? 'draft' : 'published',
    removes: where === 'server' ? [`server draft ${slug}`] : [rel(source), ...(where === 'local' && await exists(staged(slug)) ? [rel(staged(slug))] : [])],
    copyKeptIn: rel(trash),
    ...(committed ? { branch, then: 'rebuild the pages, commit the blog\'s files, push', alsoCommits: now.files, alsoPushes: now.unpushed } : { then: where === 'server' ? 'no commit' : 'local only, no commit' }),
    warnings,
  }
  if (!opts.yes) return notYet('delete', slug, plan)

  await prepareDrafts()
  await mkdir(trash, { recursive: true })
  const raw = where === 'server' ? row.text : await readFile(source, 'utf8')
  await writeFile(path.join(trash, `${slug}.md`), raw)
  let result = {}
  if (where === 'server') {
    await download(slug)
    if (await exists(cached(slug))) await rename(cached(slug), path.join(trash, 'files'))
    if (!await deleteDraft(slug, row.rev)) conflict(slug)
  } else if (committed) result = await ship(`blog: remove ${slug}`, exclude, () => deletePost(slug), () => writeFile(source, raw))
  else {
    await rm(source)
    if (where === 'local' && await exists(staged(slug))) await rename(staged(slug), path.join(trash, 'files'))
    if (where === 'repo') await build()
  }
  if (leftover) await dropServerDraft(slug, leftover, warnings)
  await rm(path.join(DRAFTS, '.preview', slug), { recursive: true, force: true })
  return { slug, deleted: true, copy: rel(trash), ...result, warnings }
}

// ---- command line
const OPTIONS = {
  json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  title: { type: 'string' }, file: { type: 'string', short: 'f' }, tags: { type: 'string' }, description: { type: 'string' },
  date: { type: 'string' }, comments: { type: 'string' }, slug: { type: 'string' }, alt: { type: 'string', multiple: true },
  drafts: { type: 'boolean' }, published: { type: 'boolean' }, serve: { type: 'boolean' }, port: { type: 'string' },
  yes: { type: 'boolean' }, force: { type: 'boolean' }, 'allow-branch': { type: 'boolean' },
  offline: { type: 'boolean' }, rev: { type: 'string' },
}
const WRITE = ['file', ...FIELDS]
const ALLOWED = {
  help: [], list: ['drafts', 'published'], show: [], new: [...WRITE, 'slug'], draft: [...WRITE, 'slug'], edit: [...WRITE, 'rev'],
  attach: ['alt'], check: [], preview: ['serve', 'port'], upload: [], publish: ['yes', 'force', 'allow-branch'],
  unpublish: ['yes', 'allow-branch'], delete: ['yes', 'allow-branch'],
}
// these can also work with local drafts only
for (const [command, list] of Object.entries(ALLOWED)) if (!['help', 'upload'].includes(command)) list.push('offline')

async function run(command, [slug, ...rest], opts) {
  if (command !== 'attach' && rest.length) fail(`unexpected argument: ${rest[0]}`)
  if (['help', 'list', 'new', 'draft'].includes(command) && slug && command !== 'help') fail(`unexpected argument: ${slug}`)
  switch (command) {
    case 'help': return { help: HELP }
    case 'list': {
      const posts = (await everyPost(opts)).map(summary).sort((a, b) => b.date.localeCompare(a.date))
      return { posts: posts.filter((p) => (!opts.drafts || p.draft) && (!opts.published || !p.draft)) }
    }
    case 'show': {
      const { post, where, row } = await find(slug, opts)
      if (row) await remember(slug, row.rev)
      return {
        post: { ...summary({ ...post, where }), body: post.body },
        ...(row ? { rev: row.rev, url: draftUrl(slug) } : { file: rel(path.join(where === 'local' ? DRAFTS : POSTS, `${slug}.md`)) }),
      }
    }
    case 'new': case 'draft': return create(opts)
    case 'edit': return edit(slug, opts)
    case 'attach': return attach(slug, rest, opts)
    case 'check': {
      const found = await find(slug, opts)
      const problems = await check(found)
      const ok = !problems.some((p) => p.level === 'error')
      return { ok, exitCode: ok ? 0 : 1, slug, problems }
    }
    case 'preview': {
      const port = Number(opts.port ?? 0)
      if (!Number.isInteger(port) || port < 0 || port > 65535) fail('bad --port')
      const { where, out, file, files } = await preview(slug, opts)
      const online = where === 'server' ? { online: draftUrl(slug) } : {}
      if (!opts.serve) return { slug, file, ...online, note: `styles and images need a server: node blog/cli.js preview ${slug} --serve` }
      return { slug, file, ...online, url: await serve(slug, out, files, port) }
    }
    case 'upload': return upload(slug)
    case 'publish': return publish(slug, opts)
    case 'unpublish': return unpublish(slug, opts)
    case 'delete': return remove(slug, opts)
  }
}

// plain output: enough to read at a glance; --json has everything
function print(command, r) {
  if (r.help) return console.log(r.help)
  if (command === 'list') {
    if (!r.posts.length) return console.log('no posts')
    for (const p of r.posts) console.log(`${p.status.padEnd(9)}  ${p.where.padEnd(6)}  ${p.date.padEnd(16)}  ${p.slug}  "${p.title}"${p.tags.length ? `  [${p.tags.join(', ')}]` : ''}`)
    return
  }
  if (command === 'show') {
    const { body, ...p } = r.post
    console.log(`# ${p.status}: ${r.file ?? `server, rev ${r.rev}, ${r.url}`}`)
    return process.stdout.write(serializePost({ ...p, body }))
  }
  if (command === 'attach') {
    for (const a of r.attached) console.log(`${a.markdown}\n  -> ${a.file}${a.private ? ' (private until publish)' : ''}`)
    return
  }
  if (command === 'check') {
    for (const p of r.problems) console.log(`${p.level}: ${p.message}`)
    return console.log(r.problems.length ? `${r.problems.length} problem(s)` : 'no problems')
  }
  const show = (o, indent = '') => {
    for (const [k, v] of Object.entries(o)) {
      if (['ok', 'exitCode', 'dryRun'].includes(k) || (Array.isArray(v) && !v.length)) continue
      if (Array.isArray(v)) console.log(`${indent}${k}:\n${v.map((x) => `${indent}  ${x}`).join('\n')}`)
      else if (v && typeof v === 'object') { console.log(`${indent}${k}:`); show(v, `${indent}  `) }
      else console.log(`${indent}${k}: ${v}`)
    }
  }
  if (r.dryRun) console.log(`dry run: ${command} ${r.slug} needs --yes`)
  show(r)
}

const argv = process.argv.slice(2)
let json = argv.includes('--json')
try {
  const { values: opts, positionals: [first, ...args] } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true })
  json = !!opts.json
  const command = opts.help || !first ? 'help' : first
  if (!Object.hasOwn(ALLOWED, command)) fail(`unknown command "${command}" (see: node blog/cli.js help)`)
  const bad = Object.keys(opts).find((k) => k !== 'json' && k !== 'help' && !ALLOWED[command].includes(k))
  if (bad) fail(`${command} doesn't take --${bad}`)
  const { exitCode = 0, ...result } = await run(command, command === 'help' ? [] : args, opts)
  if (json) console.log(JSON.stringify({ ok: exitCode === 0, ...result }))
  else print(command, result)
  process.exitCode = exitCode
} catch (e) {
  if (json) console.log(JSON.stringify({ ok: false, error: e.message, conflict: e.conflict, problems: e.problems }))
  else console.error(`error: ${e.message}`)
  process.exitCode = 1
}
