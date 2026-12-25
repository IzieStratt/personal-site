// node --test src/blog/blog-drafts.test.mjs
// The online editor's private drafts: the real request handler, with D1 as node:sqlite (real schema
// files) and GitHub as an in-memory repo. No network.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { handleBlogAdmin, BLOG_ADMIN_PATHS } from './blog-admin.js'

const ORIGIN = 'https://blog.izie.top'
const year = new Date().getUTCFullYear()
const schema = (f) => readFileSync(new URL(f, import.meta.url), 'utf8')

// the bits of D1's api in use. like D1, blobs come back as arrays
function d1() {
  const db = new DatabaseSync(':memory:')
  db.exec(schema('../../blog/schema.sql'))
  db.exec(schema('../../blog/schema.sql')) // safe to run again
  db.exec(schema('../account/schema.sql'))
  try { db.exec(schema('../account/migrate-v3.sql')) } catch {} // auth_at, if schema.sql doesn't have it
  const fix = (row) => row && Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? [...v] : v]))
  const statement = (sql, values = []) => ({
    bind: (...v) => statement(sql, v),
    first: async (column) => { const row = fix(db.prepare(sql).get(...values)); return row ? (column ? row[column] : row) : null },
    all: async () => ({ results: db.prepare(sql).all(...values).map(fix) }),
    run: async () => { db.prepare(sql).run(...values); return { success: true } },
  })
  return {
    db,
    prepare: (sql) => statement(sql),
    batch: async (list) => {
      db.exec('BEGIN')
      try {
        const out = []
        for (const s of list) out.push(await s.all())
        db.exec('COMMIT')
        return out
      } catch (e) { db.exec('ROLLBACK'); throw e }
    },
  }
}

const blobSha = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')

function github() {
  const repo = { files: new Map(), calls: [], commits: [], breakRef: false, blobs: new Map(), trees: new Map(), pending: new Map() }
  let n = 0
  globalThis.fetch = async (url, { method = 'GET', body } = {}) => {
    const u = new URL(url)
    const p = u.pathname.replace('/repos/o/r', '')
    const data = body && JSON.parse(body)
    repo.calls.push(`${method} ${p}`)
    const ok = (d, status = 200) => Response.json(d, { status })
    if (p.startsWith('/contents/')) {
      const file = p.slice('/contents/'.length)
      const entry = (f) => ({ name: f.split('/').pop(), path: f, sha: blobSha(repo.files.get(f)) })
      if (method === 'GET') {
        if (repo.files.has(file)) return ok({ ...entry(file), content: repo.files.get(file).toString('base64') })
        const inside = [...repo.files.keys()].filter((f) => f.startsWith(`${file}/`))
        return inside.length ? ok(inside.map(entry)) : ok({}, 404)
      }
      if (method === 'PUT') {
        if (repo.files.has(file) && data.sha !== blobSha(repo.files.get(file))) return ok({}, 409)
        repo.files.set(file, Buffer.from(data.content, 'base64'))
      } else repo.files.delete(file)
      return ok({ commit: { sha: `c${++n}`.padEnd(40, '0') } })
    }
    if (p === '/git/ref/heads/main') return ok({ object: { sha: 'head' } })
    if (p === '/git/commits/head') return ok({ tree: { sha: 'tree' } })
    if (p === '/git/blobs') { const sha = `b${++n}`; repo.blobs.set(sha, Buffer.from(data.content, 'base64')); return ok({ sha }) }
    if (p === '/git/trees') { const sha = `t${++n}`; repo.trees.set(sha, data.tree); return ok({ sha }) }
    if (p === '/git/commits') { const sha = `c${++n}`.padEnd(40, '0'); repo.pending.set(sha, data); return ok({ sha }) }
    if (p === '/git/refs/heads/main') {
      if (repo.breakRef) return ok({}, 500)
      const commit = repo.pending.get(data.sha)
      const tree = repo.trees.get(commit.tree)
      for (const e of tree) repo.files.set(e.path, repo.blobs.get(e.sha))
      repo.commits.push({ message: commit.message, paths: tree.map((e) => e.path) })
      return ok({})
    }
    return ok({}, 404)
  }
  return repo
}

let env, repo, live
beforeEach(() => {
  repo = github()
  live = new Map() // what the deployed site serves
  env = {
    COMMENTS: d1(), BLOG_REPO: 'o/r', BLOG_BRANCH: 'main', GITHUB_TOKEN: 'x',
    ASSETS: { fetch: async (r) => { const p = decodeURIComponent(new URL(r.url).pathname); return live.has(p) ? new Response(live.get(p)) : new Response('', { status: 404 }) } },
  }
  for (const [id, handle, token] of [['1', 'izie', 'owner'], ['2', 'someone', 'other']]) {
    env.COMMENTS.db.prepare('INSERT INTO accounts (id, handle, display_name, created) VALUES (?, ?, ?, ?)').run(id, handle, handle, '')
    env.COMMENTS.db.prepare('INSERT INTO account_sessions (token_hash, account_id, expires, auth_at) VALUES (?, ?, ?, 0)').run(createHash('sha256').update(token).digest('hex'), id, Date.now() + 60_000)
  }
})

async function call(method, path, { as = 'owner', body, headers = {}, origin = true } = {}) {
  const url = new URL(path, ORIGIN)
  assert.ok(BLOG_ADMIN_PATHS(url.pathname), `${path} isn't routed to the editor`)
  return handleBlogAdmin(new Request(url, {
    method,
    headers: { ...(as ? { cookie: `__Secure-izie_account=${as}` } : {}), ...(method !== 'GET' && origin ? { origin: ORIGIN, 'x-blog': '1' } : {}), ...headers },
    body: body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body),
  }), env, url)
}
const save = async (slug, post) => (await call('PUT', `/api/posts/${slug}`, { body: { title: 'Secret', date: '2026-01-02T03:04', tags: '', draft: true, ...post } })).json()
const attach = async (slug, name, bytes) => (await call('POST', `/api/drafts/${slug}/files?name=${name}`, { body: bytes })).json()
const count = (table) => env.COMMENTS.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n

test('a draft and its files are a plain 404 to anyone but the owner', async () => {
  await save('new', { body: 'secretbody' })
  const a = await attach('secret', 'p.png', Buffer.from('secretpic'))
  const paths = ['/draft/secret', `/api/drafts/secret/files/${year}/p.png`, '/draft/no-such-draft', `/api/drafts/nope/files/${year}/p.png`]
  for (const as of [null, 'other', 'forged']) {
    const seen = []
    for (const path of paths) {
      const res = await call('GET', path, { as })
      assert.equal(res.status, 404, path)
      assert.match(res.headers.get('cache-control'), /no-store/)
      seen.push(await res.text())
    }
    assert.equal(new Set(seen).size, 1)
    assert.equal((await call('POST', '/api/drafts/secret/files?name=x.png', { as, body: Buffer.from('x') })).status, 404)
    assert.equal((await call('GET', '/api/posts', { as })).status, 401)
    assert.equal((await call('GET', '/api/posts/secret', { as })).status, 401)
  }
  assert.equal((await call('PUT', '/api/posts/secret', { origin: false, body: { title: 'x' } })).status, 403)
  assert.equal((await call('POST', '/api/drafts/secret/files?name=x.png', { origin: false, body: Buffer.from('x') })).status, 403)

  const page = await call('GET', '/draft/secret')
  assert.equal(page.status, 200)
  assert.match(page.headers.get('cache-control'), /no-store/)
  assert.match(page.headers.get('x-robots-tag'), /noindex/)
  assert.match(await page.text(), /noindex[\s\S]*secretbody/)
  await save('secret', { body: `secretbody\n\n${a.markdown}`, rev: (await (await call('GET', '/api/posts/secret')).json()).rev })
  assert.match(await (await call('GET', '/draft/secret')).text(), new RegExp(`src="/api/drafts/secret/files/${year}/p.png"`))
  const file = await call('GET', `/api/drafts/secret/files/${year}/p.png`)
  assert.equal(await file.text(), 'secretpic')
  assert.equal(file.headers.get('content-type'), 'image/png')
  assert.match(file.headers.get('cache-control'), /no-store/)
})

test('saving a draft and attaching to it makes no GitHub call', async () => {
  const first = await save('new', { body: 'one', description: 'd' })
  assert.equal(first.server, true)
  const second = await save(first.slug, { body: 'two', rev: first.rev })
  assert.notEqual(second.rev, first.rev)
  await attach(first.slug, 'p.png', Buffer.from('pic'))
  assert.deepEqual(repo.calls, [])
  assert.equal((await (await call('GET', '/api/posts/secret')).json()).description, 'd')
  assert.equal((await save('new', { body: 'same title' })).slug, 'secret-2')
  live.set('/__subdomains/blog/post/taken/', 'a page')
  assert.equal((await save('new', { title: 'taken', body: '' })).slug, 'taken-2')
  assert.deepEqual(repo.calls, [])
})

test('a stale save is a conflict', async () => {
  const first = await save('new', { body: 'one' })
  await save('secret', { body: 'two', rev: first.rev })
  for (const rev of [first.rev, undefined]) {
    const res = await call('PUT', '/api/posts/secret', { body: { title: 'Secret', draft: true, body: 'stale', rev } })
    assert.equal(res.status, 409)
  }
  assert.match((await (await call('GET', '/api/posts/secret')).json()).body, /two/)
  // published or deleted elsewhere: an open editor must not bring it back
  await call('DELETE', '/api/posts/secret')
  assert.equal((await call('PUT', '/api/posts/secret', { body: { title: 'Secret', draft: true, body: 'x', rev: first.rev } })).status, 409)
  assert.equal(count('drafts'), 0)
})

test('publishing puts the post and its used files in one commit, then removes the draft', async () => {
  const first = await save('new', { body: 'one' })
  const used = await attach('secret', 'used.png', Buffer.from('used'))
  await attach('secret', 'unused.png', Buffer.from('unused'))
  const publish = (rev) => call('PUT', '/api/posts/secret', { body: { title: 'Secret', draft: false, body: `final ${used.markdown}`, rev } })

  repo.breakRef = true
  const failed = await publish(first.rev)
  assert.equal(failed.status, 502)
  const { error, rev } = await failed.json()
  assert.match(error, /your draft is saved/)
  assert.equal(repo.files.size, 0)
  assert.equal(count('drafts'), 1)
  assert.equal(count('draft_files'), 2)
  assert.match((await (await call('GET', '/api/posts/secret')).json()).body, /^final/)

  repo.breakRef = false
  const done = await (await publish(rev)).json()
  assert.equal(done.published, true, done.error)
  assert.equal(repo.commits.length, 1)
  assert.deepEqual(repo.commits[0].paths.sort(), ['blog/posts/secret.md', `website/public/cdn/blog/${year}/used.png`])
  assert.doesNotMatch(repo.files.get('blog/posts/secret.md').toString(), /draft: true/)
  assert.equal(count('drafts'), 0)
  assert.equal(count('draft_files'), 0)
})

test('publishing never goes over a different post or public file', async () => {
  const first = await save('new', { body: 'one' })
  const a = await attach('secret', 'p.png', Buffer.from('mine'))
  repo.files.set(`website/public/cdn/blog/${year}/p.png`, Buffer.from('theirs'))
  const body = { title: 'Secret', draft: false, body: a.markdown, rev: first.rev }
  const clash = await call('PUT', '/api/posts/secret', { body })
  assert.equal(clash.status, 409)
  repo.files.delete(`website/public/cdn/blog/${year}/p.png`)
  repo.files.set('blog/posts/secret.md', Buffer.from('---\ntitle: other\n---\n\nother\n'))
  const res = await call('PUT', '/api/posts/secret', { body: { ...body, rev: (await clash.json()).rev } })
  assert.equal(res.status, 409)
  assert.match(repo.files.get('blog/posts/secret.md').toString(), /other/)
  assert.equal(count('drafts'), 1)
})

test('large attachments round trip, whole and in ranges, with the editor\'s or the cli\'s part size', async () => {
  await save('new', { body: 'x' })
  const big = randomBytes(5_000_000)
  await attach('secret', 'big.mp4', big)
  const insert = env.COMMENTS.db.prepare('INSERT INTO draft_files VALUES (?, ?, ?, ?)')
  for (let part = 0, at = 0; at < big.length; part++, at += 45_000) insert.run('secret', `${year}/cli.mp4`, part, big.subarray(at, at + 45_000))
  for (const name of ['big.mp4', 'cli.mp4']) {
    const path = `/api/drafts/secret/files/${year}/${name}`
    assert.ok(Buffer.from(await (await call('GET', path)).arrayBuffer()).equals(big), name)
    const some = await call('GET', path, { headers: { range: 'bytes=899990-1900009' } })
    assert.equal(some.status, 206)
    assert.ok(Buffer.from(await some.arrayBuffer()).equals(big.subarray(899990, 1900010)), name)
  }
})

test('published posts are edited as before, and old repo drafts stay readable', async () => {
  repo.files.set('blog/posts/pub.md', Buffer.from('---\ntitle: pub\ndate: 2026-01-01T00:00\ntags: \n---\n\nhello\n'))
  repo.files.set('blog/posts/old.md', Buffer.from('---\ntitle: old\ndate: 2026-01-01T00:00\ntags: \ndraft: true\n---\n\nolddraft\n'))
  const edited = await save('pub', { title: 'pub', draft: false, body: 'edited' })
  assert.ok(edited.commit)
  assert.match(repo.files.get('blog/posts/pub.md').toString(), /edited/)
  assert.equal((await call('GET', '/draft/pub')).status, 404)

  assert.match(await (await call('GET', '/draft/old')).text(), /olddraft/)
  assert.equal((await call('GET', '/draft/old', { as: null })).status, 404)
  repo.calls.length = 0
  const moved = await save('old', { title: 'old', body: 'private now' })
  assert.equal(moved.server, true)
  assert.deepEqual(repo.calls.filter((c) => !c.startsWith('GET')), [])
  assert.match(repo.files.get('blog/posts/old.md').toString(), /olddraft/)
  const list = await (await call('GET', '/api/posts')).json()
  assert.deepEqual(list.map((p) => p.slug).sort(), ['old', 'pub'])
  const done = await (await call('PUT', '/api/posts/old', { body: { title: 'old', draft: false, body: 'private now', rev: moved.rev } })).json()
  assert.equal(done.published, true, done.error)
  assert.match(repo.files.get('blog/posts/old.md').toString(), /private now/)
})
