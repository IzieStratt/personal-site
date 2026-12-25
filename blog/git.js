// publishing = a git commit of the blog's files, then a push (GitHub deploys it). Only blog paths are
// touched, so anything else you have lying around uncommitted stays exactly as it is.
// Shared by the local editor (server.js) and cli.js.
import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { ARCHIVES, ARCHIVE_INDEX, CDN, POSTS, REPO, SITE } from './store.js'

export const git = (...args) => promisify(execFile)('git', args, { cwd: REPO, maxBuffer: 8 << 20 }).then((r) => r.stdout.trim())

const BLOG_PATHS = [POSTS, SITE, path.join(CDN, 'blog'), ARCHIVES, ARCHIVE_INDEX].map((p) => path.relative(REPO, p))

// pathspecs for the blog's files, or [] if git has nothing there. `exclude` lists files to leave out.
async function blogSpecs(exclude) {
  const paths = []
  // tracked (including since deleted) or new and not ignored; git errors on a path it has nothing for
  for (const p of BLOG_PATHS) if (await git('ls-files', '-co', '--exclude-standard', '--', p)) paths.push(p)
  // never return only excludes: git would read that as "everything else in the repo"
  return paths.length ? [...paths, ...exclude.map((f) => `:(exclude,literal)${f}`)] : []
}

const lines = (s) => s.split('\n').filter(Boolean)

// what commitAndPush would send right now
export async function pending({ exclude = [] } = {}) {
  const specs = await blogSpecs(exclude)
  return {
    files: specs.length ? lines(await git('-c', 'core.quotePath=false', 'status', '--porcelain', '-uall', '--', ...specs)).map((l) => l.trim()) : [],
    unpushed: lines(await git('log', '--oneline', '@{u}..HEAD').catch(() => '')),
  }
}

const lastLines = (e) => String(e.stderr || e.message).trim().split('\n').slice(-2).join(' ')

export async function commitAndPush(message, { exclude = [] } = {}) {
  const specs = await blogSpecs(exclude)
  let changed = ''
  if (specs.length) {
    await git('add', '-A', '--', ...specs)
    changed = await git('diff', '--cached', '--name-only', '--', ...specs)
  }
  if (changed) {
    try {
      await git('commit', '-m', message, '--', ...specs)
    } catch (e) {
      await git('reset', '-q', '--', ...specs).catch(() => {})
      throw Object.assign(new Error(`the commit failed, nothing was committed: ${lastLines(e)}`), { committed: false })
    }
  }
  const branch = await git('branch', '--show-current')
  // a commit from an earlier failed push is still waiting; push it too
  const waiting = Number(await git('rev-list', '--count', '@{u}..HEAD').catch(() => '1'))
  if (!changed && !waiting) return { nothing: true, branch }
  try {
    await git('push', 'origin', 'HEAD')
  } catch (e) {
    throw Object.assign(new Error(`committed, but the push failed: ${lastLines(e)}`), { committed: true })
  }
  return { pushed: true, branch, commit: await git('rev-parse', '--short', 'HEAD') }
}
