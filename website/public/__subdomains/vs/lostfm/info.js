// Artist and song pages: /lostfm/artist/?name=X and /lostfm/track/?artist=X&name=Y.
// izie's numbers come from /lostfm/api/item; artwork and listen links from /lostfm/api/info.
import { esc, icon, art, fmt, ago, plays } from './ui.js'
import { safeLink } from './lib.js'

const type = document.body.dataset.type
const q = new URLSearchParams(location.search)
const artist = (type === 'track' ? q.get('artist') : q.get('name')) || ''
const name = type === 'track' ? q.get('name') || '' : artist
const el = document.getElementById('info')

// both services always get a button: the direct link when we have one, a search for it when not
const term = encodeURIComponent(type === 'track' ? `${artist} ${name}` : artist)
const listen = (href, service, ic, search) => {
  const u = safeLink(href)
  return `<a class="btn" href="${esc(u || search)}" rel="noopener noreferrer" target="_blank">${icon(ic)} ${u ? 'Listen' : 'Search'} on ${service}</a>`
}

const WINDOWS = [['7d', 'last 7 days'], ['30d', 'last 30 days'], ['all', 'all time']]
const date = (ts) => new Date(ts * 1000).toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric' })
const when = (ts) => new Date(ts * 1000).toLocaleString('en', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
const trackHref = (t) => `../track/?${new URLSearchParams({ artist: t.artist, name: t.name })}`
const stat = (label, value, small = '') =>
  `<div class="stat"><dt>${label}</dt><dd>${value}</dd>${small ? `<small>${small}</small>` : ''}</div>`

function numbers(s) {
  if (!s) return '<p class="empty err">Couldn\'t load izie\'s plays. Try again in a bit.</p>'
  const known = WINDOWS.filter(([k]) => s.counts[k])
  if (!known.length && !s.recent.length) {
    return `<p class="empty">${s.full ? 'izie hasn\'t played this yet.' : 'Not in izie\'s top plays or her last 50.'}</p>`
  }
  const cards = []
  for (const [k, label] of WINDOWS) {
    const n = s.counts[k]
    if (n === null) continue
    cards.push(stat(label, fmt(n), s.ranks[k] ? `#${fmt(s.ranks[k])} ${type}` : ''))
  }
  if (s.first) cards.push(stat('first listen', date(s.first)))
  if (s.last) cards.push(stat('last listen', ago(s.last), when(s.last)))
  const note = s.full ? '' : `<p class="note muted">Only her top lists and last 50 plays are published so far, so older plays and the first listen aren't shown.</p>`
  return `<dl class="stats">${cards.join('')}</dl>${note}`
}

function recent(s) {
  if (!s?.recent.length) return ''
  return `<section aria-labelledby="h-recent">
    <div class="section-head"><h2 id="h-recent">${icon('clock')} Recent plays</h2></div>
    <ol class="rows plain-rows">${s.recent.map((r) => `<li>
      <span class="text">${type === 'track'
        ? `<span class="name">${esc(when(r.ts))}</span>`
        : `<span class="name" title="${esc(r.name)}"><a class="plain" href="${esc(trackHref(r))}">${esc(r.name)}</a></span><span class="by">${esc(when(r.ts))}</span>`}</span>
      <time datetime="${new Date(r.ts * 1000).toISOString()}">${ago(r.ts)}</time></li>`).join('')}</ol>
  </section>`
}

function tracks(s) {
  if (type === 'track' || !s?.tracks.length) return ''
  return `<section aria-labelledby="h-tracks">
    <div class="section-head"><h2 id="h-tracks">${icon('chart')} Most played songs</h2><span class="muted">all time</span></div>
    <ol class="rows plain-rows">${s.tracks.map((t) => `<li>
      <span class="text"><span class="name" title="${esc(t.name)}"><a class="plain" href="${esc(trackHref(t))}">${esc(t.name)}</a></span></span>
      <span class="muted">${plays(t.plays)}</span></li>`).join('')}</ol>
  </section>`
}

function draw(d, s) {
  const links = listen(d?.spotify, 'Spotify', 'spotify', `https://open.spotify.com/search/${term}`)
    + listen(d?.apple, 'Apple Music', 'apple', `https://music.apple.com/us/search?term=${term}`)
  const byline = type === 'track' ? `<p class="since">by <a href="../artist/?name=${encodeURIComponent(artist)}">${esc(artist)}</a></p>` : ''
  el.innerHTML = `
    <header class="profile item">
      ${art(d?.image, name, 'cover')}
      <div><h1>${esc(name)}</h1>${byline}
        <div class="nav">${links}</div>
      </div>
    </header>
    <section aria-labelledby="h-stats">
      <div class="section-head"><h2 id="h-stats">${icon('music')} izie's plays</h2>
        ${s?.generated_at ? `<span class="muted">updated ${ago(s.generated_at)}</span>` : ''}</div>
      ${numbers(s)}
    </section>
    ${tracks(s)}
    ${recent(s)}`
}

const get = async (url) => {
  const r = await fetch(url)
  if (!r.ok) throw new Error(String(r.status))
  return r.json()
}

async function load() {
  if (!artist || !name) { el.innerHTML = '<p class="empty">Nothing here.</p>'; return }
  document.title = `${name} · lostfm`
  const query = new URLSearchParams({ type, artist, name })
  // artwork and links are a nicety: her numbers still show if that lookup fails, and the other way round
  const [d, s] = await Promise.all([get(`../api/info?${query}`).catch(() => null), get(`../api/item?${query}`).catch(() => null)])
  if (!d && !s) { el.innerHTML = '<p class="empty err">Couldn\'t load this. Try again in a bit.</p>'; return }
  draw(d, s)
}
load()
