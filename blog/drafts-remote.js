// The server copy of drafts (D1 tables `drafts` and `draft_files`) as cli.js uses it.
// The online editor's side of the same tables is src/blog/blog-drafts.js.
import { randomUUID } from 'node:crypto'
import { blob, d1, text } from './d1.js'

// D1 takes statements up to 100KB, and hex doubles the size
const PART = 45_000
// parts per wrangler call: macOS allows ~1MB of arguments, linux only 128KB per argument
const PER_CALL = process.platform === 'linux' ? 1 : 7
export const MAX_TEXT = process.platform === 'linux' ? PART : 6 * PART
export const MAX_FILE = 25 << 20 // the online editor's upload limit

const rows = async (sql) => (await d1(sql))[0].results

export const listDrafts = () => rows('SELECT slug, text, updated, rev, base FROM drafts ORDER BY updated DESC')
export const getDraft = async (slug) => (await rows(`SELECT slug, text, updated, rev, base FROM drafts WHERE slug = ${text(slug)}`))[0] ?? null

function chunks(s) {
  const buf = Buffer.from(s, 'utf8')
  if (buf.length > MAX_TEXT) throw new Error(`the draft is ${buf.length} bytes; the limit from the command line is ${MAX_TEXT}`)
  const out = []
  for (let at = 0; at < buf.length || !out.length;) {
    let end = Math.min(at + PART, buf.length)
    while (end < buf.length && (buf[end] & 0xc0) === 0x80) end-- // don't split a character
    out.push(buf.subarray(at, end).toString('utf8'))
    at = end
  }
  return out
}

// the first statement does the compare-and-swap; the rest append, and only if it won
async function write(slug, content, first) {
  const rev = randomUUID()
  const [head, ...rest] = chunks(content)
  const updated = text(new Date().toISOString())
  const sql = [first(text(head), updated, text(rev)),
    ...rest.map((c) => `UPDATE drafts SET text = text || ${text(c)} WHERE slug = ${text(slug)} AND rev = ${text(rev)}`)]
  return (await d1(sql.join(';')))[0].results.length ? rev : null
}

// the new rev, or null if there's already a draft with this slug
export const createDraft = (slug, content, base = null) => write(slug, content, (body, updated, rev) =>
  `INSERT INTO drafts (slug, text, updated, rev, base) VALUES (${text(slug)}, ${body}, ${updated}, ${rev}, ${base ? text(base) : 'NULL'}) ON CONFLICT (slug) DO NOTHING RETURNING rev`)

// the new rev, or null if the draft changed (or went) since `old` was read
export const updateDraft = (slug, content, old) => write(slug, content, (body, updated, rev) =>
  `UPDATE drafts SET text = ${body}, updated = ${updated}, rev = ${rev} WHERE slug = ${text(slug)} AND rev = ${text(old)} RETURNING rev`)

// false (and nothing removed) if it changed since `rev`
export async function deleteDraft(slug, rev) {
  const match = `slug = ${text(slug)} AND rev = ${text(rev)}`
  const out = await d1(`DELETE FROM draft_files WHERE slug = ${text(slug)} AND EXISTS (SELECT 1 FROM drafts WHERE ${match}); DELETE FROM drafts WHERE ${match} RETURNING slug`)
  return out[1].results.length > 0
}

// finished uploads only: a file is written under .upload-* and renamed once it is all there
export const listFiles = (slug) => rows(`SELECT slug, name, SUM(length(data)) AS size, COUNT(*) AS parts FROM draft_files WHERE substr(name, 1, 1) != '.'${slug ? ` AND slug = ${text(slug)}` : ''} GROUP BY slug, name`)

export async function readDraftFile(slug, name) {
  const where = `slug = ${text(slug)} AND name = ${text(name)}`
  const out = []
  // a few parts at a time: the editor's are up to 900KB each
  for (let at = 0; ; at += 8) {
    const page = await rows(`SELECT hex(data) AS h FROM draft_files WHERE ${where} ORDER BY part LIMIT 8 OFFSET ${at}`)
    out.push(...page.map((r) => Buffer.from(r.h, 'hex')))
    if (page.length < 8) break
  }
  if (!out.length) throw new Error(`the server has no file ${name} for draft ${slug}`)
  return Buffer.concat(out)
}

export async function writeDraftFile(slug, name, buf) {
  if (buf.length > MAX_FILE) throw new Error(`${name} is over ${MAX_FILE >> 20}MB`)
  const temp = text(`.upload-${randomUUID()}`)
  const inserts = []
  for (let part = 0, at = 0; at < buf.length || !part; part++, at += PART) {
    inserts.push(`INSERT INTO draft_files (slug, name, part, data) VALUES (${text(slug)}, ${temp}, ${part}, ${blob(buf.subarray(at, at + PART))})`)
  }
  while (inserts.length >= PER_CALL) await d1(inserts.splice(0, PER_CALL).join(';'))
  await d1([...inserts,
    `DELETE FROM draft_files WHERE slug = ${text(slug)} AND name = ${text(name)}`,
    `UPDATE draft_files SET name = ${text(name)} WHERE slug = ${text(slug)} AND name = ${temp}`].join(';'))
}
