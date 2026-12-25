// The izie-blog D1 database from this machine, through `wrangler d1 execute` with your own login.
// Env for testing against a local database:
//   COMMENTS_LOCAL=<persist dir>  COMMENTS_WRANGLER_CONFIG=<wrangler.jsonc>  COMMENTS_DB=<name>
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { REPO } from './store.js'

const run = promisify(execFile)
const DB = process.env.COMMENTS_DB || 'izie-blog'
const LOCAL = process.env.COMMENTS_LOCAL
const CONFIG = process.env.COMMENTS_WRANGLER_CONFIG

// SQL goes as --command, not --file: a remote --file import takes the whole database (comments,
// sign-ins) offline while it runs and doesn't return rows. Returns one { results } per statement.
export async function d1(command) {
  const args = ['d1', 'execute', DB, ...(LOCAL ? ['--local', '--persist-to', LOCAL] : ['--remote']), ...(CONFIG ? ['-c', CONFIG] : []), '--json', `--command=${command}`]
  try {
    const { stdout } = await run('wrangler', args, { cwd: REPO, maxBuffer: 128 << 20 })
    return JSON.parse(stdout)
  } catch (e) {
    throw explain(e)
  }
}

// never include e.message: it repeats the command line, which holds draft contents
function explain(e) {
  const out = `${e.stdout || ''}\n${e.stderr || ''}`
  if (e.code === 'ENOENT') return new Error('wrangler is not installed (brew install wrangler), or use --offline')
  if (/not authenticated|wrangler login|CLOUDFLARE_API_TOKEN|Authentication error|\b10000\b.*auth/i.test(out)) {
    return new Error('not logged in to Cloudflare. Run: wrangler login   (or use --offline to work on local drafts only)')
  }
  if (/no such table: (drafts|draft_files)/.test(out)) {
    return new Error(`the draft tables don't exist yet. Run: wrangler d1 execute ${DB} ${LOCAL ? '--local' : '--remote'} --file blog/schema.sql`)
  }
  const why = out.match(/"text":\s*"((?:[^"\\]|\\.)*)"/)?.[1] ?? out.trim().split('\n').filter(Boolean).slice(-2).join(' ')
  return new Error(`wrangler d1 failed: ${why.slice(0, 400) || e.code}`)
}

// values go in as hex, so nothing ever needs quoting
export const text = (s) => `CAST(X'${Buffer.from(String(s), 'utf8').toString('hex')}' AS TEXT)`
export const blob = (b) => `X'${b.toString('hex')}'`
