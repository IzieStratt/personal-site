// Incidents for the status page banner and the alert email. Only service names, states, times and one of the
// fixed phrases in reasonFor() are published: raw check details stay out, and an agent can't write free text.
export const MAIL_AFTER_MS = 10 * 60000 // a blip shorter than this never mails
export const SHOW_RESOLVED_MS = 60 * 60000
export const INVESTIGATING_MS = 2 * 60 * 60000 // lapses unless renewed, so a dead agent can't leave it up

// what is wrong, in words that are safe to publish
export function reasonFor(item, result, results, items) {
  const detail = result.detail || ''
  if (item.kind === 'beat') {
    const beats = items.filter((i) => i.kind === 'beat')
    const allQuiet = beats.length > 1 && beats.every((b) => results.find((r) => r.id === b.id)?.state === 'down')
    return allQuiet ? "the server can't be reached" : 'stopped running'
  }
  if (item.kind === 'github') return 'its last automated run failed'
  if (item.kind === 'email') return 'mail is no longer routed correctly'
  if (item.kind === 'backup') return 'no new backup in over 36 hours'
  const code = detail.match(/HTTP (\d{3})/)?.[1]
  if (code) return `returning errors (HTTP ${code})`
  if (/timed out/.test(detail)) return 'not responding in time'
  if (/unreachable/.test(detail)) return "can't be reached"
  return "loads, but isn't working properly"
}

// `store` is the last result, `results` this run's [{ id, state, detail }], `items` the services that exist.
// Returns { store, down, recovered }: the ids to mail about. Set `mailed` / `mailedUp` only once the mail is sent.
export function step(store, results, items, now) {
  const next = {}
  for (const item of items) {
    const r = results.find((x) => x.id === item.id)
    let cur = store[item.id] && { ...store[item.id] }
    if (r?.state === 'down') {
      if (!cur || cur.resolvedAt) cur = { since: now }
      cur.reason = reasonFor(item, r, results, items)
    } else if (r?.state === 'up' || r?.state === 'degraded') {
      if (cur && !cur.resolvedAt) cur.resolvedAt = now
    } else if (/paused/.test(r?.detail || '')) cur = undefined
    // resolved ones are dropped once they have been shown, unless the "back up" mail still has to go out
    if (cur?.resolvedAt && now - cur.resolvedAt > SHOW_RESOLVED_MS && (!cur.mailed || cur.mailedUp)) cur = undefined
    if (cur) next[item.id] = cur
  }
  const down = [], recovered = []
  for (const item of items) {
    const c = next[item.id]
    if (!c) continue
    // a heartbeat is only "down" after 15 quiet minutes, so it doesn't wait again
    if (!c.resolvedAt && !c.mailed && now - c.since >= (item.kind === 'beat' ? 0 : MAIL_AFTER_MS)) down.push(item.id)
    if (c.resolvedAt && c.mailed && !c.mailedUp) recovered.push(item.id)
  }
  return { store: next, down, recovered }
}

export function publicIncidents(store, investigating, items, now) {
  return items.flatMap((item) => {
    const c = store[item.id]
    if (!c || (c.resolvedAt && now - c.resolvedAt > SHOW_RESOLVED_MS)) return []
    const state = c.resolvedAt ? 'resolved' : investigating[item.id] > now ? 'investigating' : 'detected'
    return [{ id: item.id, name: item.name, reason: c.reason || 'down', state, since: c.since, resolvedAt: c.resolvedAt || null }]
  })
}

export function mailText(names, down, recovered, store = {}) {
  const lines = [...down.map((id) => `DOWN: ${names[id]}${store[id]?.reason ? `, ${store[id].reason}` : ''}`), ...recovered.map((id) => `back up: ${names[id]}`)]
  const subject = down.length ? `[izie status] down: ${down.map((id) => names[id]).join(', ')}` : `[izie status] back up: ${recovered.map((id) => names[id]).join(', ')}`
  return { subject, text: `${lines.join('\n')}\n\nhttps://status.izie.top/\n` }
}
