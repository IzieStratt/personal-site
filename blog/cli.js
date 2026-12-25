// Command line tool for the blog, for people and coding agents:  node blog/cli.js help
//
// Drafts made here live in blog/drafts/ (gitignored), attachments included, so nothing about them
// reaches the public repo or the site until `publish --yes` moves them into blog/posts and the cdn.
import http from 'node:http'
import { constants } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { build } from './build.js'
import { commitAndPush, git, pending } from './git.js'
import { render } from './markdown.js'
import {
  CDN, COMMENT_SETTINGS, DRAFTS, POSTS, PUBLIC, REPO, SITE, attachmentLink, attachmentName, deletePost, frontMatter,
  getPost, listPosts, savePost, serializePost, slugify, tagSlug,
} from './store.js'

// post dates have no zone and CI builds in UTC, so build the same way here (otherwise feed.xml churns)
process.env.TZ = 'UTC'

const HELP = `blog cli: write, preview and publish posts on blog.izie.top

  node blog/cli.js <command> [options]        add --json to any command for machine-readable output

Posts start as DRAFTS. Drafts and their attachments are kept in blog/drafts/, which git ignores, so
they are not in the public repo or on the site. Nothing is committed or pushed except by publish,
unpublish and delete with --yes. Get the owner's explicit OK before using --yes.

commands
  list [--drafts|--published]     every post: slug, status, date, tags, title
  show <slug>                     one post: front matter and body
  new --title T --file F          create a draft (alias: draft). F is a markdown file, or - for stdin.
      [--tags a,b] [--description D] [--date 2026-01-31T12:00] [--comments on|locked|off] [--slug s]
      F may start with front matter (title, tags, description, date, comments); options win over it,
      and then --title is not needed. Fails if the slug is taken.
  edit <slug> [--file F] [--title T] [--tags a,b] [--description D] [--date d] [--comments c]
      changes only what you pass. --file replaces the body (plus any front matter keys it has).
      --tags "" or --description "" clears; --comments default follows the blog-wide setting.
  attach <slug> <files...> [--alt "what the picture shows"]
      copies files to where the post will serve them from and prints the markdown to paste into the
      body. It does not edit the body. Repeat --alt once per file, in order.
  check <slug>                    missing images and files, missing alt text, broken local links
  preview <slug> [--serve] [--port N]
      builds the post as it would look, into blog/drafts/.preview/. --serve also serves it on
      127.0.0.1, prints the URL and keeps running until killed (run it in the background).
  publish <slug> [--yes]          without --yes: only prints what would happen. With it: moves the
      draft and the attachments it uses into place, builds, commits the blog's files and pushes
      (GitHub deploys main). On a published post it sends your edits. --force ignores check errors.
  unpublish <slug> [--yes]        takes a post off the site and makes it a local draft again.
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

// { post, dir, local, draft }: local means it only exists in blog/drafts
async function find(slug) {
  checkSlug(slug)
  const [local, repo] = await Promise.all([tryGet(slug, DRAFTS), tryGet(slug, POSTS)])
  if (local && repo) {
    fail(`"${slug}" exists both as a local draft (${rel(path.join(DRAFTS, `${slug}.md`))}) and in ${rel(POSTS)} (made with the editor?). Rename one of the two files.`)
  }
  if (local) return { post: { ...local, draft: true }, dir: DRAFTS, local: true, draft: true }
  if (repo) return { post: repo, dir: POSTS, local: false, draft: repo.draft }
  return fail(`no post called "${slug}" (see: list)`)
}

const everyPost = async () => [
  ...(await listPosts(DRAFTS)).map((p) => ({ ...p, draft: true, local: true })),
  ...(await listPosts(POSTS)).map((p) => ({ ...p, local: false })),
]

const summary = ({ body, local, ...p }) => ({ ...p, status: p.draft ? 'draft' : 'published', local })

// ---- links and attachments
const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')

// every image/video/link in a body, read back from the rendered html so code blocks don't count
function linksIn(body) {
  return [...render(body).matchAll(/<(img|video|audio|a) (?:src|href)="([^"]*)"(?: alt="([^"]*)")?/g)]
    .map(([, tag, url, alt]) => ({ tag, url: unescape(url), alt: alt === undefined ? undefined : unescape(alt) }))
}

const decode = (s) => { try { return decodeURIComponent(s) } catch { return s } }
// the path on our site a url points at, or null if it's somewhere else
function localPath(url) {
  const own = url.match(/^https?:\/\/blog\.izie\.top(\/.*)?$/i) ? url.replace(/^https?:\/\/[^/]+/i, '') || '/'
    : url.match(/^https?:\/\/izie\.top\/cdn\//i) ? url.replace(/^https?:\/\/[^/]+/i, '') : url
  if (!own.startsWith('/') || own.startsWith('//')) return null
  return decode(own.split(/[?#]/)[0])
}

// attachments a body uses, as "<year>/<name>"
const attachmentsIn = (body) => [...new Set(linksIn(body)
  .map((l) => localPath(l.url)?.match(/^\/cdn\/blog\/(\d{4})\/([^/]+)$/))
  .filter(Boolean).map((m) => `${m[1]}/${m[2]}`))]

const staged = (slug) => path.join(DRAFTS, 'files', slug)
const published = (file) => path.join(CDN, 'blog', file)

async function filesUnder(dir) {
  const out = []
  for (const year of await readdir(dir).catch(() => [])) {
    for (const name of await readdir(path.join(dir, year)).catch(() => [])) out.push(`${year}/${name}`)
  }
  return out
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
  const { post, local } = found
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
    } else if ((m = p.match(/^\/cdn\/blog\/(\d{4}\/[^/]+)$/)) && local && await onDisk(staged(post.slug), m[1])) {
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
  const taken = (await everyPost()).find((p) => p.slug.toLowerCase() === slug.toLowerCase())
  if (taken) fail(`"${slug}" already exists (${taken.draft ? 'draft' : 'published'}). Change it with: edit ${taken.slug}, or pick another with --slug`)
  const post = { slug, date: now(), tags: [], description: '', comments: '', body: '', ...set, draft: true }
  await prepareDrafts()
  await savePost(post, DRAFTS, 'wx')
  return { post: summary({ ...post, local: true }), file: rel(path.join(DRAFTS, `${slug}.md`)) }
}

async function edit(slug, opts) {
  const found = await find(slug)
  const set = await changes(opts)
  if (!Object.keys(set).length) fail('nothing to change: pass --file, --title, --tags, --description, --date or --comments')
  const post = { ...found.post, ...set }
  await savePost(post, found.dir)
  return {
    post: summary({ ...post, local: found.local }),
    file: rel(path.join(found.dir, `${slug}.md`)),
    changed: Object.keys(set),
    ...(found.draft ? {} : { note: `saved locally only; the site changes after: publish ${slug} --yes` }),
  }
}

async function attach(slug, files, opts) {
  const { local } = await find(slug)
  if (!files.length) fail('which files? attach <slug> <files...>')
  // read them all first, so one bad path doesn't leave half of them attached
  const inputs = await Promise.all(files.map(async (f) => ({
    from: f,
    buf: await readFile(path.resolve(f)).catch((e) => fail(`can't read ${f}: ${e.code || e.message}`)),
  })))
  if (local) await prepareDrafts()
  const year = String(new Date().getUTCFullYear())
  const alts = opts.alt ?? []
  const out = []
  for (const [i, { from, buf }] of inputs.entries()) {
    const pub = path.join(CDN, 'blog', year)
    const drafts = (await readdir(path.join(DRAFTS, 'files')).catch(() => [])).map((s) => path.join(staged(s), year))
    const file = await attachmentName(from, buf, [pub, ...drafts])
    // already public under this name with these bytes: nothing to copy
    const already = await onDisk(pub, file.name)
    const dir = local ? path.join(staged(slug), year) : pub
    if (!already) {
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, file.name), buf)
    }
    const link = attachmentLink(year, file, alts[i] ?? (alts.length === 1 ? alts[0] : undefined))
    out.push({ from, file: rel(path.join(already ? pub : dir, file.name)), private: local && !already, ...link })
  }
  return { attached: out }
}

// ---- preview
async function preview(slug) {
  const { post } = await find(slug)
  const out = path.join(DRAFTS, '.preview', slug)
  await prepareDrafts()
  await mkdir(out, { recursive: true })
  const others = (await listPosts(POSTS)).filter((p) => p.slug !== slug)
  const posts = [...others, { ...post, draft: false }].sort((a, b) => b.date.localeCompare(a.date))
  await build({ out, posts })
  return { out, file: path.join(out, 'post', slug, 'index.html') }
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.xml': 'application/xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.pdf': 'application/pdf', '.woff2': 'font/woff2',
}

// the preview pages, the post's private attachments, then the real site and shared cdn
async function serve(slug, out, port) {
  const server = http.createServer(async (req, res) => {
    // drafts are private: only answer to our own address (no dns rebinding)
    const { port } = server.address()
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) { res.writeHead(403); return res.end() }
    const p = decode(new URL(req.url, 'http://x').pathname)
    const roots = [[out, p]]
    if (p.startsWith('/cdn/blog/')) roots.push([staged(slug), p.slice('/cdn/blog/'.length)])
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
    if (e.committed) fail(`${e.message}\nThe commit is kept. Once the problem is fixed (often: git pull --rebase), push it with: git push origin HEAD`, { committed: true })
    await undo()
    await build()
    throw e
  }
}

const notYet = (command, slug, plan) => ({ exitCode: 2, ok: false, dryRun: true, slug, plan, next: `nothing was changed. With the owner's OK: node blog/cli.js ${command} ${slug} --yes` })

async function publish(slug, opts) {
  const { post, local, draft } = await find(slug)
  const branch = await checkBranch(opts)
  const problems = await check({ post, local })
  const errors = problems.filter((p) => p.level === 'error')

  const moves = [], unused = []
  if (local) {
    const used = attachmentsIn(post.body)
    for (const f of await filesUnder(staged(slug))) {
      if (!used.includes(f)) { unused.push(rel(path.join(staged(slug), f))); continue }
      const from = path.join(staged(slug), f), to = published(f)
      if (await exists(to)) {
        if (!(await readFile(to)).equals(await readFile(from))) fail(`a different file is already public at ${rel(to)}. Attach yours again (it gets a new name) and update the link.`)
      } else moves.push({ from, to })
    }
  }
  if (errors.length && !opts.force) fail(`not publishing, check found:\n  ${errors.map((e) => e.message).join('\n  ')}\nFix these, or pass --force.`, { problems })

  const exclude = await heldBack(slug)
  const { files, unpushed } = await pending({ exclude })
  const warnings = problems.map((p) => p.message)
  if (unused.length) warnings.push(`attached but not used in the body, stays private: ${unused.join(', ')}`)
  if (exclude.length) warnings.push(`other uncommitted drafts are left out: ${exclude.join(', ')}`)
  const plan = {
    title: post.title,
    date: post.date,
    status: draft ? 'draft -> published' : 'published (sending edits)',
    url: `https://blog.izie.top/post/${slug}/`,
    branch,
    makesPublic: [
      ...(draft ? [rel(path.join(POSTS, `${slug}.md`))] : []),
      ...moves.map((m) => rel(m.to)),
    ],
    alsoCommits: files,
    alsoPushes: unpushed,
    then: 'rebuild the pages, commit the blog\'s files, push',
    warnings,
  }
  if (!opts.yes) return notYet('publish', slug, plan)

  const source = path.join(POSTS, `${slug}.md`)
  const before = local ? null : await readFile(source, 'utf8')
  const copied = []
  let wrote = false
  const result = await ship(`blog: ${post.title}`, exclude, async () => {
    for (const m of moves) { await copy(m.from, m.to); copied.push(m.to) }
    await savePost({ ...post, draft: false }, POSTS, local ? 'wx' : 'w')
    wrote = true
  }, async () => {
    for (const f of copied) await rm(f, { force: true })
    if (local && wrote) await rm(source, { force: true })
    else if (!local) await writeFile(source, before)
  }).catch(async (e) => {
    if (e.committed && local) await forgetDraft(slug, moves)
    throw e
  })
  if (local) await forgetDraft(slug, moves)
  return { slug, url: plan.url, ...result, warnings }
}

// once a draft is committed, its private copy goes
async function forgetDraft(slug, moves) {
  await rm(path.join(DRAFTS, `${slug}.md`), { force: true })
  for (const m of moves) await rm(m.from, { force: true })
  await dropEmpty(slug)
  await rm(path.join(DRAFTS, '.preview', slug), { recursive: true, force: true })
}

async function unpublish(slug, opts) {
  const { post, draft } = await find(slug)
  if (draft) fail(`"${slug}" is already a draft`)
  const branch = await checkBranch(opts)
  // attachments only this post uses come down with it
  const shared = new Set((await everyPost()).filter((p) => p.slug !== slug).flatMap((p) => attachmentsIn(p.body)))
  const files = []
  for (const f of attachmentsIn(post.body)) if (!shared.has(f) && await exists(published(f))) files.push(f)
  const exclude = await heldBack(slug)
  const now = await pending({ exclude })
  const warnings = ['anything already pushed stays readable in the public git history, and archived copies of its links stay up']
  const plan = {
    title: post.title, branch,
    removes: [rel(path.join(POSTS, `${slug}.md`)), ...files.map((f) => rel(published(f)))],
    becomes: rel(path.join(DRAFTS, `${slug}.md`)),
    alsoCommits: now.files, alsoPushes: now.unpushed,
    then: 'rebuild the pages, commit the blog\'s files, push',
    warnings,
  }
  if (!opts.yes) return notYet('unpublish', slug, plan)

  const source = path.join(POSTS, `${slug}.md`)
  const before = await readFile(source, 'utf8')
  await prepareDrafts()
  const kept = []
  const result = await ship(`blog: unpublish ${slug}`, exclude, async () => {
    for (const f of files) {
      const to = path.join(staged(slug), f)
      if (!await exists(to)) await copy(published(f), to)
      kept.push(f)
    }
    await savePost({ ...post, draft: true }, DRAFTS, 'wx')
    await deletePost(slug)
    for (const f of kept) await rm(published(f))
  }, async () => {
    for (const f of kept) if (!await exists(published(f))) await copy(path.join(staged(slug), f), published(f))
    await writeFile(source, before)
    await rm(path.join(DRAFTS, `${slug}.md`), { force: true })
    for (const f of kept) await rm(path.join(staged(slug), f), { force: true })
    await dropEmpty(slug)
  })
  return { slug, draft: plan.becomes, ...result, warnings }
}

async function remove(slug, opts) {
  const { post, dir, local, draft } = await find(slug)
  const source = path.join(dir, `${slug}.md`)
  // only a file git already has needs a commit; anything else just goes
  const committed = !local && await git('cat-file', '-e', `HEAD:${rel(source)}`).then(() => true, () => false)
  const branch = committed ? await checkBranch(opts) : null
  const trash = path.join(DRAFTS, '.trash', `${slug}-${Date.now()}`)
  const exclude = committed ? await heldBack(slug) : []
  const now = committed ? await pending({ exclude }) : null
  const kept = local ? [] : attachmentsIn(post.body).map((f) => rel(published(f)))
  const plan = {
    title: post.title, status: draft ? 'draft' : 'published',
    removes: [rel(source), ...(local && await exists(staged(slug)) ? [rel(staged(slug))] : [])],
    copyKeptIn: rel(trash),
    ...(committed ? { branch, then: 'rebuild the pages, commit the blog\'s files, push', alsoCommits: now.files, alsoPushes: now.unpushed } : { then: 'local only, no commit' }),
    warnings: kept.length ? [`attachments stay where they are: ${kept.join(', ')}`] : [],
  }
  if (!opts.yes) return notYet('delete', slug, plan)

  await prepareDrafts()
  await mkdir(trash, { recursive: true })
  const before = serializePost(post)
  const raw = await readFile(source, 'utf8').catch(() => before)
  await writeFile(path.join(trash, `${slug}.md`), raw)
  let result = {}
  if (committed) result = await ship(`blog: remove ${slug}`, exclude, () => deletePost(slug), () => writeFile(source, raw))
  else {
    await rm(source)
    if (local && await exists(staged(slug))) await rename(staged(slug), path.join(trash, 'files'))
    if (!local) await build()
  }
  await rm(path.join(DRAFTS, '.preview', slug), { recursive: true, force: true })
  return { slug, deleted: true, copy: rel(trash), ...result, warnings: plan.warnings }
}

// ---- command line
const OPTIONS = {
  json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  title: { type: 'string' }, file: { type: 'string', short: 'f' }, tags: { type: 'string' }, description: { type: 'string' },
  date: { type: 'string' }, comments: { type: 'string' }, slug: { type: 'string' }, alt: { type: 'string', multiple: true },
  drafts: { type: 'boolean' }, published: { type: 'boolean' }, serve: { type: 'boolean' }, port: { type: 'string' },
  yes: { type: 'boolean' }, force: { type: 'boolean' }, 'allow-branch': { type: 'boolean' },
}
const WRITE = ['file', ...FIELDS]
const ALLOWED = {
  help: [], list: ['drafts', 'published'], show: [], new: [...WRITE, 'slug'], draft: [...WRITE, 'slug'], edit: WRITE,
  attach: ['alt'], check: [], preview: ['serve', 'port'], publish: ['yes', 'force', 'allow-branch'],
  unpublish: ['yes', 'allow-branch'], delete: ['yes', 'allow-branch'],
}

async function run(command, [slug, ...rest], opts) {
  if (command !== 'attach' && rest.length) fail(`unexpected argument: ${rest[0]}`)
  if (['help', 'list', 'new', 'draft'].includes(command) && slug && command !== 'help') fail(`unexpected argument: ${slug}`)
  switch (command) {
    case 'help': return { help: HELP }
    case 'list': {
      const posts = (await everyPost()).map(summary).sort((a, b) => b.date.localeCompare(a.date))
      return { posts: posts.filter((p) => (!opts.drafts || p.draft) && (!opts.published || !p.draft)) }
    }
    case 'show': {
      const { post, dir, local } = await find(slug)
      return { post: { ...summary({ ...post, local }), body: post.body }, file: rel(path.join(dir, `${slug}.md`)) }
    }
    case 'new': case 'draft': return create(opts)
    case 'edit': return edit(slug, opts)
    case 'attach': return attach(slug, rest, opts)
    case 'check': {
      const found = await find(slug)
      const problems = await check(found)
      const ok = !problems.some((p) => p.level === 'error')
      return { ok, exitCode: ok ? 0 : 1, slug, problems }
    }
    case 'preview': {
      const port = Number(opts.port ?? 0)
      if (!Number.isInteger(port) || port < 0 || port > 65535) fail('bad --port')
      const { out, file } = await preview(slug)
      if (!opts.serve) return { slug, file, note: `styles and images need a server: node blog/cli.js preview ${slug} --serve` }
      return { slug, file, url: await serve(slug, out, port) }
    }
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
    for (const p of r.posts) console.log(`${p.status.padEnd(9)}  ${p.date.padEnd(16)}  ${p.slug}  "${p.title}"${p.tags.length ? `  [${p.tags.join(', ')}]` : ''}`)
    return
  }
  if (command === 'show') {
    const { body, ...p } = r.post
    console.log(`# ${p.status}: ${r.file}`)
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
  if (json) console.log(JSON.stringify({ ok: false, error: e.message, problems: e.problems }))
  else console.error(`error: ${e.message}`)
  process.exitCode = 1
}
