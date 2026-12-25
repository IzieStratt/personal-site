// node --test blog/cli.test.mjs
// Runs the real cli against a throwaway copy of the blog (with its own bare "origin"), never this repo.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const exec = promisify(execFile)
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(BLOG_|GIT_)/.test(k)))
const PNG = Buffer.from('89504e470d0a1a0a', 'hex')

async function sandbox(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'blog-cli-'))) // macOS: /var is a link, and build.js compares paths
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = path.join(root, 'repo'), origin = path.join(root, 'origin.git')
  const at = (p) => path.join(repo, p)
  const git = (...args) => exec('git', args, { cwd: repo, env }).then((r) => r.stdout.trim())
  await mkdir(at('blog/posts'), { recursive: true })
  await mkdir(at('website/public/__subdomains/blog'), { recursive: true })
  for (const f of await readdir(path.join(SOURCE, 'blog'))) {
    if (/\.(js|txt)$/.test(f)) await cp(path.join(SOURCE, 'blog', f), at(`blog/${f}`))
  }
  await cp(path.join(SOURCE, '.gitignore'), at('.gitignore'))
  await writeFile(at('blog/posts/old.md'), '---\ntitle: old\ndate: 2026-01-01T00:00\ntags: a\n---\n\nhello\n')
  await exec('git', ['init', '-q', '--bare', origin], { env })
  await git('init', '-q', '-b', 'main')
  for (const [k, v] of [['user.name', 'test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'], ['core.hooksPath', '.git/hooks']]) await git('config', k, v)
  await git('remote', 'add', 'origin', origin)

  const cli = async (args, input) => {
    const child = spawn(process.execPath, [at('blog/cli.js'), ...args, '--json'], { cwd: root, env })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stdin.end(input ?? '')
    const code = await new Promise((r) => child.on('close', r))
    return { code, ...JSON.parse(out) }
  }
  await exec(process.execPath, [at('blog/build.js')], { env: { ...env, TZ: 'UTC' } })
  await git('add', '-A')
  await git('commit', '-qm', 'start')
  await git('push', '-qu', 'origin', 'main')
  return { root, repo, origin, at, git, cli }
}

// every file git would ship plus everything on disk under the served folder, as one string
async function publicText({ at, git }) {
  const walk = async (dir) => (await Promise.all((await readdir(dir, { withFileTypes: true })).map((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]))).flat()
  const files = [...await walk(at('website')), ...(await git('ls-files', '-co', '--exclude-standard')).split('\n').map(at)]
    .filter((f) => !/\/blog\/[\w.-]+\.(js|txt)$/.test(f) && !f.endsWith('.gitignore'))
  return (await Promise.all(files.map(async (f) => `${f}\n${await readFile(f, 'utf8').catch(() => '')}`))).join('\n')
}

async function draft(box) {
  const pic = path.join(box.root, 'secretpic.png')
  await writeFile(pic, PNG)
  assert.equal((await box.cli(['new', '--title', 'Secretdraft', '--tags', 'secrettag', '--file', '-'], 'secretbody')).code, 0)
  const { attached: [a] } = await box.cli(['attach', 'secretdraft', pic, '--alt', 'a picture'])
  await box.cli(['edit', 'secretdraft', '--file', '-'], `secretbody [link](https://secretlink.example/x)\n\n${a.markdown}\n`)
  return a
}

test('a draft never reaches the build, the public folders or git', async (t) => {
  const box = await sandbox(t)
  const a = await draft(box)
  assert.equal(a.private, true)
  assert.equal(a.markdown, '![a picture](/cdn/blog/' + new Date().getUTCFullYear() + '/secretpic.png)')
  const preview = await box.cli(['preview', 'secretdraft'])
  assert.match(await readFile(preview.file, 'utf8'), /secretbody/)
  await exec(process.execPath, [box.at('blog/build.js')], { env })
  assert.doesNotMatch(await publicText(box), /secret(draft|tag|body|pic|link)/i)
  assert.equal(await box.git('status', '--porcelain', '--untracked-files=all', '--', 'blog/drafts', 'blog/posts'), '')

  // publishing some other post must not take the draft along
  await box.cli(['edit', 'old', '--file', '-'], 'edited')
  assert.equal((await box.cli(['publish', 'old', '--yes'])).pushed, true)
  assert.doesNotMatch(await publicText(box), /secret(draft|tag|body|pic|link)/i)
  assert.equal(await box.git('log', '-Ssecretbody', '--oneline', '--all'), '')
})

test('preview --serve shows the draft and its private attachment on localhost', async (t) => {
  const box = await sandbox(t)
  const a = await draft(box)
  const child = spawn(process.execPath, [box.at('blog/cli.js'), 'preview', 'secretdraft', '--serve', '--json'], { env })
  t.after(() => child.kill())
  const { url } = JSON.parse(await new Promise((r) => child.stdout.once('data', (d) => r(String(d)))))
  assert.match(await (await fetch(url)).text(), /secretbody/)
  assert.deepEqual(Buffer.from(await (await fetch(new URL(a.href, url))).arrayBuffer()), PNG)
  assert.equal((await fetch(new URL('/..%2f..%2f..%2fposts%2fold.md', url))).status, 404)
})

test('nothing is silently overwritten', async (t) => {
  const box = await sandbox(t)
  for (const args of [['new', '--title', 'old'], ['new', '--title', 'x', '--slug', 'old']]) {
    const r = await box.cli([...args, '--file', '-'], 'replacement')
    assert.equal(r.code, 1)
    assert.match(r.error, /already exists/)
  }
  await box.cli(['new', '--title', 'mine', '--file', '-'], 'first')
  assert.equal((await box.cli(['new', '--title', 'mine', '--file', '-'], 'second')).code, 1)
  assert.equal((await box.cli(['show', 'mine'])).post.body.trim(), 'first')
  assert.equal((await box.cli(['show', 'old'])).post.body.trim(), 'hello')

  // same attachment name, different bytes: both are kept
  const one = path.join(box.root, 'p.png')
  await writeFile(one, PNG)
  const first = (await box.cli(['attach', 'mine', one])).attached[0]
  await writeFile(one, 'other')
  const second = (await box.cli(['attach', 'mine', one])).attached[0]
  assert.notEqual(first.name, second.name)
  assert.deepEqual(await readFile(box.at(first.file)), PNG)
})

test('edit keeps the fields it was not given', async (t) => {
  const box = await sandbox(t)
  await box.cli(['new', '--file', '-'], '---\ntitle: T\ntags: One, two words\ndescription: about it\ndate: 2026-02-03T04:05\ncomments: locked\ndraft: false\n---\nbody one\n')
  const made = (await box.cli(['show', 't'])).post
  assert.equal(made.status, 'draft') // draft: false in the file is ignored
  await box.cli(['edit', 't', '--title', 'T2'])
  await box.cli(['edit', 't', '--file', '-'], 'body two\n')
  const { post } = await box.cli(['show', 't'])
  assert.deepEqual(post, { ...made, title: 'T2', body: 'body two\n' })
  assert.deepEqual(post.tags, ['one', 'two-words'])
  assert.equal(post.description, 'about it')
  assert.equal(post.comments, 'locked')
  assert.match((await box.cli(['edit', 't', '--file', '-'], '---\nauthor: x\n---\ny')).error, /unsupported front matter/)
})

test('check reports missing images, alt text and broken local links', async (t) => {
  const box = await sandbox(t)
  await box.cli(['new', '--title', 'c', '--file', '-'], '![](/cdn/blog/2026/nope.png)\n[a](/post/gone/) [b](other.html) [c](#nothing) [ok](/post/old/) [fine](https://example.com)\n\n```\n![x](/not/real.png)\n```\n')
  const r = await box.cli(['check', 'c'])
  assert.equal(r.code, 1)
  assert.deepEqual(r.problems.map((p) => p.type).sort(), ['broken-link', 'broken-link', 'broken-link', 'missing-alt', 'missing-file'])
  assert.match((await box.cli(['publish', 'c', '--yes'])).error, /not publishing/)
})

test('publish, unpublish and delete need --yes', async (t) => {
  const box = await sandbox(t)
  const a = await draft(box)
  const head = await box.git('rev-parse', 'origin/main')
  const dry = await box.cli(['publish', 'secretdraft'])
  assert.equal(dry.code, 2)
  assert.equal(dry.dryRun, true)
  assert.ok(dry.plan.makesPublic.some((f) => f.endsWith('secretpic.png')))
  assert.equal(await box.git('rev-parse', 'HEAD'), head)
  assert.equal(existsSync(box.at('blog/posts/secretdraft.md')), false)
  assert.equal(existsSync(box.at(`website/public${a.href}`)), false)

  // something else lying around is not committed
  await writeFile(box.at('note.txt'), 'mine')
  const done = await box.cli(['publish', 'secretdraft', '--yes'])
  assert.equal(done.pushed, true, done.error)
  assert.equal(await box.git('rev-parse', 'origin/main'), await box.git('rev-parse', 'HEAD'))
  assert.equal(await box.git('status', '--porcelain'), '?? note.txt')
  assert.equal(existsSync(box.at(`website/public${a.href}`)), true)
  assert.match(await readFile(box.at('website/public/__subdomains/blog/index.html'), 'utf8'), /Secretdraft/)

  for (const command of ['unpublish', 'delete']) assert.equal((await box.cli([command, 'secretdraft'])).code, 2)
  assert.equal(existsSync(box.at('blog/posts/secretdraft.md')), true)

  const down = await box.cli(['unpublish', 'secretdraft', '--yes'])
  assert.equal(down.pushed, true, down.error)
  assert.equal(existsSync(box.at(`website/public${a.href}`)), false)
  assert.equal(existsSync(box.at('website/public/__subdomains/blog/post/secretdraft')), false)
  assert.doesNotMatch(await publicText(box), /secretbody/)
  assert.equal((await box.cli(['check', 'secretdraft'])).code, 0)

  assert.equal((await box.cli(['delete', 'secretdraft'])).code, 2)
  const gone = await box.cli(['delete', 'secretdraft', '--yes'])
  assert.equal(gone.deleted, true)
  assert.match(await readFile(box.at(`${gone.copy}/secretdraft.md`), 'utf8'), /secretbody/)

  const removed = await box.cli(['delete', 'old', '--yes'])
  assert.equal(removed.pushed, true, removed.error)
  assert.equal((await box.cli(['list'])).posts.length, 0)
})

test('a failed commit leaves the draft a draft', async (t) => {
  const box = await sandbox(t)
  const a = await draft(box)
  await writeFile(box.at('.git/hooks/pre-commit'), '#!/bin/sh\nexit 1\n')
  await chmod(box.at('.git/hooks/pre-commit'), 0o755)
  const r = await box.cli(['publish', 'secretdraft', '--yes'])
  assert.match(r.error, /nothing was committed/)
  assert.equal((await box.cli(['show', 'secretdraft'])).post.status, 'draft')
  assert.equal(existsSync(box.at(`website/public${a.href}`)), false)
  assert.equal(await box.git('status', '--porcelain'), '')
})

test('publishing refuses a branch that does not deploy, and leaves editor drafts that were never committed', async (t) => {
  const box = await sandbox(t)
  await writeFile(box.at('blog/posts/editor.md'), '---\ntitle: editor\ndate: 2026-01-02T00:00\ntags: \ndraft: true\n---\n\nunsent\n')
  await box.git('checkout', '-qb', 'side')
  assert.match((await box.cli(['publish', 'old'])).error, /only main deploys/)
  await box.git('checkout', '-q', 'main')
  await box.cli(['edit', 'old', '--file', '-'], 'edited')
  assert.equal((await box.cli(['publish', 'old', '--yes'])).pushed, true)
  assert.equal(await box.git('status', '--porcelain'), '?? blog/posts/editor.md')
})
