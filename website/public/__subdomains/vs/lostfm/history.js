// All calendar and snapshot dates use the same UTC boundaries as the public heatmap.
const DAY = 864e5
export const dayKey = (input = Date.now()) => new Date(input).toISOString().slice(0, 10)
function range(now) {
  const last = Date.parse(dayKey(now))
  return [last - (364 + new Date(last).getUTCDay()) * DAY, last]
}
export function readDay(input, now = Date.now()) {
  if (typeof input !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input)) return null
  const date = Date.parse(`${input}T00:00:00Z`)
  const [first, last] = range(now)
  return date >= first && date <= last && dayKey(date) === input ? date : null
}
export function daysInMonth(input, now = Date.now()) {
  const date = new Date(readDay(input, now) ?? now)
  const year = date.getUTCFullYear(), month = date.getUTCMonth()
  const start = Date.UTC(year, month, 1)
  const count = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  const days = Array.from({ length: count }, (_, i) => {
    const key = dayKey(start + i * DAY)
    return { key, number: i + 1, available: readDay(key, now) !== null }
  })
  return { start, firstWeekday: new Date(start).getUTCDay(), days }
}
export function shiftMonth(input, offset, now = Date.now()) {
  const date = new Date(readDay(input, now) ?? now)
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1)
  const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset + 1, 0)
  const [first, last] = range(now)
  return end < first || start > last ? null : dayKey(Math.max(start, first))
}
export function recentDay(day, recent) {
  const result = new Map(), seen = new Set()
  for (const { ts, name, artist } of recent) {
    if (!Number.isInteger(ts) || !name || !artist || dayKey(ts * 1000) !== day) continue
    const id = JSON.stringify([name, artist]), key = JSON.stringify([ts, name, artist])
    if (seen.has(key)) continue
    seen.add(key)
    if (!result.has(id)) result.set(id, { name, artist, plays: 0 })
    result.get(id).plays++
  }
  return [...result.values()]
}
export function pickTracks(archive, fallback) {
  // The current public snapshot can cover more tracks than the archive just after rollout.
  // The two sources overlap; take the higher count per track rather than adding both.
  const tracks = new Map()
  for (const track of [...(Array.isArray(archive) ? archive : []), ...fallback]) {
    if (typeof track?.name !== 'string' || typeof track.artist !== 'string' || !Number.isInteger(track.plays) || track.plays < 1) continue
    const key = JSON.stringify([track.name, track.artist])
    if (!tracks.has(key) || tracks.get(key).plays < track.plays) tracks.set(key, track)
  }
  const list = [...tracks.values()].sort((a, b) => b.plays - a.plays || a.name.localeCompare(b.name) || a.artist.localeCompare(b.artist))
  return { tracks: list, seen: list.reduce((sum, track) => sum + track.plays, 0) }
}
