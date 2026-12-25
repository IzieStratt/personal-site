// Turns blog/posts/*.md into the static pages in website/public/__subdomains/blog.
// Run directly (node blog/build.js) or via the editor, which calls build() after every save.
import { writeFile, mkdir, rm, copyFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { render, esc } from './markdown.js'
import { ORIGIN, day, filterBox, page, postList, postPage } from './page.js'
import { SITE, listPosts, readArchives } from './store.js'

// out and posts are only changed by `cli.js preview`, which builds a draft into a private folder
export async function build({ out = SITE, posts } = {}) {
  const archives = await readArchives()
  const all = (posts ?? await listPosts()).filter((p) => !p.draft)
  const ctx = { onLink: (url) => archives[url]?.href }

  await rm(path.join(out, 'post'), { recursive: true, force: true })
  await rm(path.join(out, 'tag'), { recursive: true, force: true })
  const write = async (rel, text) => {
    const file = path.join(out, rel)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, text)
  }

  const counts = new Map()
  for (const p of all) for (const t of p.tags) counts.set(t, (counts.get(t) || 0) + 1)
  const sorted = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))

  await write('index.html', page({
    title: 'blog',
    foot: all.length ? '\n    <script src="/filter.js" defer></script>' : '',
    body: `      <h1>BLOG</h1>
      ${all.length ? `${filterBox(sorted)}\n      ${postList(all)}` : "<p>huh, why's nothing here?</p>\n      <p>meoww mrrpp meoeweawww</p>"}`,
  }))

  for (const [t] of counts) {
    const posts = all.filter((p) => p.tags.includes(t))
    await write(`tag/${t}/index.html`, page({
      title: `${t} - blog`,
      body: `      <h1>#${esc(t)}</h1>
      <p class="subtitle">${posts.length} post${posts.length === 1 ? '' : 's'}, <a href="/">all of them</a></p>
      ${postList(posts)}`,
    }))
  }

  for (const p of all) await write(`post/${p.slug}/index.html`, postPage(p, ctx))

  await copyFile(new URL('./comments-client.js', import.meta.url), path.join(out, 'comments.js'))
  await copyFile(new URL('./filter-client.js', import.meta.url), path.join(out, 'filter.js'))

  const updated = (all[0]?.date || new Date().toISOString())
  await write('feed.xml', `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Izie's blog</title>
  <id>${ORIGIN}/</id>
  <link href="${ORIGIN}/"/>
  <link rel="self" href="${ORIGIN}/feed.xml"/>
  <updated>${new Date(updated).toISOString()}</updated>
${all.slice(0, 30).map((p) => `  <entry>
    <title>${esc(p.title)}</title>
    <id>${ORIGIN}/post/${p.slug}/</id>
    <link href="${ORIGIN}/post/${p.slug}/"/>
    <updated>${new Date(p.date).toISOString()}</updated>
${p.tags.map((t) => `    <category term="${esc(t)}"/>`).join('\n')}
${p.description ? `    <summary>${esc(p.description)}</summary>\n` : ''}    <content type="html">${esc(render(p.body, { plainLinks: true, onLink: (u) => archives[u]?.href && ORIGIN + archives[u].href }).replace(/(src|href)="\//g, `$1="${ORIGIN}/`))}</content>
  </entry>`).join('\n')}
</feed>
`)
  return { posts: all.length, tags: counts.size }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(await build())
