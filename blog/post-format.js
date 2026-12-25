// Pure post helpers (no Node APIs) so the worker can use them too. store.js re-exports these.
// per-post comment setting: on (accept comments even if the blog-wide mode is off), locked (show the
// existing ones, accept none) or off (no comment section at all). Empty follows the blog-wide mode.
export const COMMENT_SETTINGS = ['on', 'locked', 'off']

export const tagSlug = (t) => t.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}-]/gu, '').replace(/^-+|-+$/g, '')
export const slugify = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 60) || 'post'

// splits a file into its front matter keys (only the ones actually written) and body
export function frontMatter(text) {
  const m = text.replace(/\r\n?/g, '\n').match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  const meta = {}
  for (const line of (m ? m[1] : '').split('\n')) {
    const kv = line.match(/^(\w+):\s*(.*)$/)
    if (kv) meta[kv[1]] = kv[2].trim()
  }
  return { meta, body: (m ? m[2] : text).replace(/^\n+/, '') }
}

// cleans an uploaded file's name into the parts attachment names are made of
export function attachmentParts(original) {
  const raw = (original.split(/[\\/]/).pop() || 'file').normalize('NFC')
  const dot = raw.lastIndexOf('.') > 0 ? raw.slice(raw.lastIndexOf('.')) : ''
  const ext = dot.toLowerCase().replace(/[^.a-z0-9]/g, '')
  const stem = raw.slice(0, raw.length - dot.length).replace(/[^\w.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 80) || 'file'
  return { raw, stem, ext }
}

export const MEDIA_EXT = /\.(png|jpe?g|gif|webp|svg|avif|mp4|webm|mov|mp3|ogg|wav|m4a)$/

export function attachmentLink(year, { raw, stem, ext, name }, alt) {
  const href = `/cdn/blog/${year}/${encodeURIComponent(name)}`
  const text = alt?.replace(/[[\]\n]/g, ' ').trim()
  return { href, name, markdown: MEDIA_EXT.test(ext) ? `![${text || stem.replace(/-/g, ' ')}](${href})` : `[${text || raw}](${href})` }
}

export function parsePost(slug, text) {
  const { meta, body } = frontMatter(text)
  return {
    slug,
    title: meta.title || slug,
    date: meta.date || '',
    tags: (meta.tags || '').split(',').map(tagSlug).filter(Boolean),
    draft: meta.draft === 'true',
    comments: COMMENT_SETTINGS.includes(meta.comments) ? meta.comments : '',
    description: meta.description || '',
    body,
  }
}

export function serializePost(p) {
  const head = [`title: ${p.title.replace(/\n/g, ' ')}`, `date: ${p.date}`, `tags: ${p.tags.join(', ')}`]
  if (p.description) head.push(`description: ${p.description.replace(/\n/g, ' ')}`)
  if (p.draft) head.push('draft: true')
  if (COMMENT_SETTINGS.includes(p.comments)) head.push(`comments: ${p.comments}`)
  return `---\n${head.join('\n')}\n---\n\n${p.body.replace(/\s+$/, '')}\n`
}
