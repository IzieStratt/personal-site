// Local-only moderation (node blog/server.js) through `wrangler d1 execute` with your own login. The online
// editor uses src/blog/blog-admin.js instead. Env for testing against a local database:
//   COMMENTS_LOCAL=<persist dir>  COMMENTS_WRANGLER_CONFIG=<wrangler.jsonc>  COMMENTS_DB=<name>
import { d1 } from './d1.js'

export const MODES = ['review', 'open', 'off']
export const STATUSES = ['pending', 'approved', 'hidden']

const sql = async (command) => (await d1(command))[0].results

const int = (n) => {
  if (!Number.isSafeInteger(Number(n))) throw Object.assign(new Error('bad id'), { status: 400 })
  return Number(n)
}

export const getMode = async () => (await sql("SELECT value FROM settings WHERE key = 'mode'"))[0]?.value ?? 'review'

export async function setMode(mode) {
  if (!MODES.includes(mode)) throw Object.assign(new Error('bad mode'), { status: 400 })
  await sql(`INSERT INTO settings (key, value) VALUES ('mode', '${mode}') ON CONFLICT (key) DO UPDATE SET value = excluded.value`)
}

// newest first; includes the private email, so only ever call this from the local editor
export const listComments = (status) =>
  sql(`SELECT id, post, parent, name, site, email, body, status, created FROM comments ${STATUSES.includes(status) ? `WHERE status = '${status}'` : ''} ORDER BY created DESC LIMIT 200`)

export async function setStatus(id, status) {
  if (!STATUSES.includes(status)) throw Object.assign(new Error('bad status'), { status: 400 })
  await sql(`UPDATE comments SET status = '${status}' WHERE id = ${int(id)}`)
}

// replies go with it (ON DELETE CASCADE needs foreign keys, which D1 enforces)
export const removeComment = (id) => sql(`DELETE FROM comments WHERE id = ${int(id)}`)
