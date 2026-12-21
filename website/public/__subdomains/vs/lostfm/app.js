// izie's public profile: the snapshot music-stalker pushes every couple of minutes.
import { renderProfile, esc, plays, linked } from './ui.js'
import { daysInMonth, dayKey, readDay, recentDay, pickTracks, shiftMonth } from './history.js'

const store = {
  get: (k) => { try { return localStorage.getItem(k) } catch { return null } },
  set: (k, v) => { try { localStorage.setItem(k, v) } catch {} },
}
const el = document.getElementById('profile')
const historyEl = document.getElementById('listening-history')
const layout = historyEl.querySelector('.history-layout')
const heading = historyEl.querySelector('h2')
const periods = new Set(['7d', '30d', '365d', 'all'])
const currentURL = () => new URL(location.href)
const readPeriod = () => {
  const value = currentURL().searchParams.get('range')
  return periods.has(value) ? value : store.get('lostfm.period') || '7d'
}
let period = readPeriod()
let recentLimit = 5
let stats = null
let selected = null
let pending = null
let loading = false
const labelDate = new Intl.DateTimeFormat('en', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
const labelMonth = new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'UTC' })

function historyHref(day = dayKey()) {
  const url = currentURL()
  url.searchParams.set('day', day)
  url.hash = 'listening-history'
  return url.pathname + url.search + url.hash
}

function draw() {
  renderProfile(el, stats, {
    name: 'izie', avatar: 'iz', avatarSrc: 'avatar.jpg', period, recentLimit, historyHref, emptyText: 'No stats yet.',
    onMore: () => {
      recentLimit = 50; draw(); el.querySelector('#h-recent').setAttribute('tabindex', '-1'); el.querySelector('#h-recent').focus()
    },
    onPeriod: (p) => {
      period = p; store.set('lostfm.period', p)
      const url = currentURL(); url.searchParams.set('range', p)
      history.replaceState(null, '', url); draw()
      el.querySelector(`[data-period="${p}"]`)?.focus({ preventScroll: true })
    },
  })
}

function calendar(day) {
  const { days, firstWeekday, start } = daysInMonth(day)
  const prev = shiftMonth(day, -1), next = shiftMonth(day, 1)
  const nav = (key, label, sign) => key
    ? `<a class="month-arrow" href="${esc(historyHref(key))}" aria-label="${label}" data-history>${sign}</a>`
    : `<span class="month-arrow unavailable" aria-hidden="true">${sign}</span>`
  return `<div class="card history-calendar">
    <div class="month-nav">${nav(prev, 'Previous month', '‹')}<h3>${labelMonth.format(start)}</h3>${nav(next, 'Next month', '›')}</div>
    <div class="month-days">
      ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((abbr) => `<span class="weekday">${abbr}</span>`).join('')}
      ${'<span aria-hidden="true"></span>'.repeat(firstWeekday)}
      ${days.map(({ key, number, available }) => {
        const count = stats?.daily?.[key] || 0
        if (!available) return `<span class="calendar-day unavailable" aria-hidden="true">${number}</span>`
        const text = `${labelDate.format(readDay(key))}, ${plays(count)}`
        return `<a class="calendar-day${count ? ' has-plays' : ''}" href="${esc(historyHref(key))}"${key === day ? ' aria-current="date"' : ''} aria-label="${esc(text)}" data-history><strong>${number}</strong><small>${count || ''}</small></a>`
      }).join('')}
    </div>
  </div>`
}

function renderDay(day, serverTracks, problem) {
  const target = layout.querySelector('.day-result')
  if (!target || selected !== day) return
  const total = stats?.daily?.[day] || 0
  const fallback = recentDay(day, stats?.recent || [])
  const { tracks, seen } = pickTracks(serverTracks, fallback)
  const note = !tracks.length && total
    ? (problem ? 'Track details could not load. Reload to try again.' : 'Play counts are available, but track details were not saved for this day.')
    : seen < total ? `${plays(seen)} with track details. ${problem ? "More tracks could not load." : "The rest were not saved."}` : ''
  const rows = tracks.map((track) => `<li><div><b>${linked(track.name, '', 'track', track.artist)}</b><small>${linked(track.artist, '', 'artist')}</small></div><span>${esc(plays(track.plays))}</span></li>`).join('')
  target.innerHTML = `<div class="section-head"><h3>${labelDate.format(readDay(day))}</h3><span class="muted">${esc(plays(Math.max(total, seen)))}</span></div>
    ${note ? `<p class="history-note">${esc(note)}</p>` : ''}
    ${rows ? `<ul class="day-tracks">${rows}</ul>` : !total ? '<p class="history-note">No plays that day.</p>' : ''}`
}

function showHistory({ scroll = false, moveFocus = false } = {}) {
  const url = currentURL()
  const day = url.searchParams.get('day')
  pending?.abort()
  if (!day && url.hash !== '#listening-history') { selected = null; historyEl.hidden = true; return }
  selected = readDay(day) !== null ? day : dayKey()
  const requested = selected
  historyEl.hidden = false
  layout.innerHTML = `${calendar(requested)}<div class="card day-result" aria-live="polite"><p class="history-note">Loading tracks…</p></div>`
  if (scroll) historyEl.scrollIntoView({ block: 'start' })
  if (moveFocus) {
    const current = layout.querySelector('[aria-current="date"]')
    const destination = current || heading
    destination.focus({ preventScroll: true })
  }
  const controller = new AbortController(); pending = controller
  fetch(`api/history?${new URLSearchParams({ day: requested })}`, { signal: controller.signal })
    .then((r) => { if (!r.ok) throw Error('history'); return r.json() })
    .then((r) => { if (!controller.signal.aborted) renderDay(requested, r.tracks, false) })
    .catch(() => { if (!controller.signal.aborted) renderDay(requested, [], true) })
}

document.addEventListener('click', (event) => {
  const link = event.target.closest('a[data-history]')
  if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  const inside = historyEl.contains(link)
  if (currentURL().href !== link.href) history.pushState(null, '', link.href)
  showHistory({ scroll: !inside, moveFocus: true })
})
window.addEventListener('popstate', () => { period = readPeriod(); if (stats) { draw(); showHistory({ scroll: true }) } })

async function load() {
  if (loading) return
  loading = true
  try {
    const r = await fetch('api/stats', { cache: 'no-store' })
    if (!r.ok) throw Error('stats')
    const initial = !stats
    stats = await r.json()
    if (initial || !el.contains(document.activeElement)) draw()
    if (initial) showHistory({ scroll: true })
  } catch {
    if (!stats) el.innerHTML = '<p class="empty err">Couldn\'t load stats. Try again in a bit.</p>'
  } finally { loading = false }
}

load()
setInterval(() => { if (!document.hidden) load() }, 60_000)
document.addEventListener('visibilitychange', () => { if (!document.hidden) load() })
