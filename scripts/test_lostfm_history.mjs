import test from 'node:test'
import assert from 'node:assert/strict'
import { dayStart, publicSnapshotRows } from '../src/lostfm/lostfm-core.js'
import { dayKey, daysInMonth, pickTracks, readDay, recentDay, shiftMonth } from '../website/public/__subdomains/vs/lostfm/history.js'

const now = Date.parse('2026-01-04T11:00:00Z')
const start = Date.parse('2026-01-04T00:00:00Z') / 1000
const ts = now / 1000

test('the display calendar uses UTC, bounds navigation and rejects rollover dates', () => {
  assert.equal(dayStart('2026-01-04'), start)
  assert.equal(dayStart('2026-02-30'), null)
  assert.equal(dayKey(Date.parse('2026-01-03T21:30:00-05:00')), '2026-01-04')
  assert.equal(readDay('2026-01-04', now), start * 1000)
  assert.equal(readDay('2026-01-05', now), null)
  assert.equal(readDay('2026-01-4', now), null)
  assert.equal(shiftMonth('2026-01-04', 1, now), null)
  assert.equal(shiftMonth('2026-01-04', -1, now), '2025-12-01')
  assert.equal(shiftMonth('2025-01-05', -1, now), null)
  assert.deepEqual(daysInMonth('2026-01-04', now).days.slice(3, 5), [
    { key: '2026-01-04', number: 4, available: true }, { key: '2026-01-05', number: 5, available: false },
  ])
})

test('the archive ingests only bounded fields from recent public plays', () => {
  const listen = { ts, name: ' Moon ', artist: ' Orbit ', url: 'not retained', player: 'not retained' }
  assert.deepEqual(publicSnapshotRows({ recent: [listen, { ...listen, ts: ts + 3600 }, { ...listen, ts: 0 }, null] }, ts), [
    { ts, artist: 'Orbit', name: 'Moon' },
  ])
  assert.deepEqual(publicSnapshotRows({ now_playing: listen, inbox: [listen] }, ts), [])
  assert.equal(publicSnapshotRows({ recent: Array(52).fill(listen) }, ts).length, 50)
})

test('archive and snapshot windows overlap, and repeat plays remain counted', () => {
  const a = { name: 'Moon', artist: 'Orbit' }, b = { name: 'Moon', artist: 'Stars' }
  const fallback = recentDay('2026-01-04', [
    { ...a, ts: start }, { ...a, ts: start }, { ...a, ts: start + 1 }, { ...a, ts: start - 1 }, { ...b, ts: start },
  ])
  assert.deepEqual(fallback, [{ ...a, plays: 2 }, { ...b, plays: 1 }])
  assert.deepEqual(pickTracks([{ ...a, plays: 3 }, { ...b, plays: 0 }], fallback), {
    tracks: [{ ...a, plays: 3 }, { ...b, plays: 1 }], seen: 4,
  })
})
