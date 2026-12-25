// where things live + reading/writing posts (blog/posts/<slug>.md with a little front matter)
import { readFile, writeFile, readdir, rm, mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { attachmentParts, parsePost, serializePost } from './post-format.js'

export * from './post-format.js'

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const PUBLIC = path.join(REPO, 'website/public')
export const SITE = process.env.BLOG_SITE || path.join(PUBLIC, '__subdomains/blog')
export const CDN = path.join(PUBLIC, 'cdn')
export const ARCHIVES = process.env.BLOG_ARCHIVES_DIR || path.join(CDN, 'archives', 'websites')
export const POSTS = process.env.BLOG_POSTS || path.join(REPO, 'blog/posts')
export const ARCHIVE_INDEX = process.env.BLOG_ARCHIVES || path.join(REPO, 'blog/archives.json')
// cli.js keeps its drafts (and their attachments) here: gitignored, so never pushed or served
export const DRAFTS = process.env.BLOG_DRAFTS || path.join(REPO, 'blog/drafts')


export async function listPosts(dir = POSTS) {
  await mkdir(dir, { recursive: true })
  const files = (await readdir(dir)).filter((f) => f.endsWith('.md'))
  const posts = await Promise.all(files.map(async (f) => parsePost(f.slice(0, -3), await readFile(path.join(dir, f), 'utf8'))))
  return posts.sort((a, b) => b.date.localeCompare(a.date))
}

export async function getPost(slug, dir = POSTS) {
  return parsePost(slug, await readFile(path.join(dir, `${slug}.md`), 'utf8'))
}

// flag 'wx' refuses to replace a post that already exists
export async function savePost(p, dir = POSTS, flag = 'w') {
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, `${p.slug}.md`), serializePost(p), { flag })
}

export const deletePost = (slug, dir = POSTS) => rm(path.join(dir, `${slug}.md`))

// attachment naming, shared by the local editor and cli.js. picks the name `buf` gets: same name +
// same bytes -> reuse; same name, different bytes (in any of `dirs`, or already `taken` elsewhere) ->
// keep both. names are compared ignoring case, because macOS would overwrite.
export async function attachmentName(original, buf, dirs, taken = []) {
  const { raw, stem, ext } = attachmentParts(original)
  let name = `${stem}${ext}`
  const hashed = () => `${stem}-${createHash('sha1').update(buf).digest('hex').slice(0, 8)}${ext}`
  if (taken.some((t) => t.toLowerCase() === name.toLowerCase())) return { raw, stem, ext, name: hashed() }
  for (const dir of dirs) {
    const found = (await readdir(dir).catch(() => [])).find((f) => f.toLowerCase() === name.toLowerCase())
    if (found && !(await readFile(path.join(dir, found))).equals(buf)) {
      name = hashed()
      break
    }
    if (found) name = found
  }
  return { raw, stem, ext, name }
}

// url -> { href, at }: every link we have already archived, so a link is only fetched once
export async function readArchives() {
  try { return JSON.parse(await readFile(ARCHIVE_INDEX, 'utf8')) } catch { return {} }
}
export const writeArchives = (a) => writeFile(ARCHIVE_INDEX, JSON.stringify(a, null, 2) + '\n')
