// Link previews (Slack and friends): add Open Graph tags to pages that don't have their own.
// Slack reads them from the HTML without running scripts, so they're added at the edge.
const SITES = {
  'izie.top': { name: 'izie.top', description: "Izie's site." },
  'blog.izie.top': { name: "izie's blog", description: "Posts from Izie's blog." },
  'sdmp.izie.top': { name: 'slack-datamine-plus', description: "What changed in Slack's web client." },
  'status.izie.top': { name: 'izie status', description: 'Is everything izie runs up?' },
  'vs.izie.top': { name: 'lostfm', description: "What izie is listening to.", only: /^\/lostfm(\/|$)/ },
}

// the song and artist pages are filled in by script, so their title has to come from the address
function fromAddress(url) {
  const q = url.searchParams
  if (/^\/lostfm\/track\/?$/.test(url.pathname) && q.get('name') && q.get('artist')) {
    return { title: `${q.get('name')} by ${q.get('artist')}`, description: "izie's plays of this song, on lostfm." }
  }
  if (/^\/lostfm\/artist\/?$/.test(url.pathname) && q.get('name')) {
    return { title: q.get('name'), description: "izie's plays of this artist, on lostfm." }
  }
  return {}
}

const attr = (s) => String(s).slice(0, 200).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function withUnfurl(request, response) {
  const url = new URL(request.url)
  const site = SITES[url.hostname]
  if (!site || (site.only && !site.only.test(url.pathname))) return response
  if (request.method !== 'GET' || response.status !== 200 || !(response.headers.get('content-type') || '').startsWith('text/html')) return response
  const own = fromAddress(url)
  let title = ''
  let description = ''
  let tagged = false
  return new HTMLRewriter()
    .on('head > title', { text(t) { title += t.text } })
    .on('head > meta[name="description"]', { element(e) { description = e.getAttribute('content') || '' } })
    .on('head > meta[property="og:title"]', { element() { tagged = true } })
    .on('head', {
      element(head) {
        head.onEndTag((end) => {
          if (tagged) return
          // title and description came out of HTML, so they're already escaped apart from quotes
          const t = own.title ? attr(own.title) : (title.trim() || site.name).replace(/"/g, '&quot;')
          const d = own.description || description ? attr(own.description || description) : attr(site.description)
          end.before(`<meta property="og:type" content="website"><meta property="og:site_name" content="${attr(site.name)}"><meta property="og:title" content="${t}"><meta property="og:description" content="${d}"><meta property="og:url" content="${attr(url.href)}">`, { html: true })
        })
      },
    })
    .transform(response)
}
