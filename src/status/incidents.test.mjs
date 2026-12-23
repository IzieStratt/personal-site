// node --test src/status/incidents.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { step, publicIncidents, MAIL_AFTER_MS, SHOW_RESOLVED_MS } from './incidents.js'

const items = [{ id: 'bot', name: 'Bot', kind: 'beat' }, { id: 'web', name: 'Web', kind: 'web' }]
const r = (bot, web) => [{ id: 'bot', state: bot }, { id: 'web', state: web, detail: 'secret detail' }]

test('a heartbeat mails at once, a web check after a while, each only once', () => {
  let s = step({}, r('down', 'down'), items, 0)
  assert.deepEqual(s.down, ['bot'])
  s.store.bot.mailed = true
  s = step(s.store, r('down', 'down'), items, MAIL_AFTER_MS)
  assert.deepEqual(s.down, ['web'])
})

test('a short blip never mails', () => {
  const s = step(step({}, r('up', 'down'), items, 0).store, r('up', 'up'), items, 1000)
  assert.deepEqual([s.down, s.recovered], [[], []])
})

test('recovery resolves, mails once and then drops off', () => {
  let s = step({}, r('down', 'up'), items, 0)
  s.store.bot.mailed = true
  s = step(s.store, r('up', 'up'), items, 1000)
  assert.deepEqual(s.recovered, ['bot'])
  assert.equal(publicIncidents(s.store, {}, items, 1000)[0].state, 'resolved')
  s.store.bot.mailedUp = true
  assert.deepEqual(step(s.store, r('up', 'up'), items, 2000 + SHOW_RESOLVED_MS).store, {})
})

test('unknown keeps an incident, a deliberate pause clears it', () => {
  const s = step({}, r('down', 'up'), items, 0)
  assert.ok(step(s.store, r('unknown', 'up'), items, 1).store.bot)
  assert.deepEqual(step(s.store, [{ id: 'bot', state: 'unknown', detail: 'heartbeats paused' }], items, 1).store, {})
})

test('investigating lapses, and nothing but name, state and times is published', () => {
  const { store } = step({}, r('up', 'down'), items, 0)
  const [seen] = publicIncidents(store, { web: 10 }, items, 5)
  assert.equal(seen.state, 'investigating')
  assert.deepEqual(Object.keys(seen).sort(), ['id', 'name', 'resolvedAt', 'since', 'state'])
  assert.equal(publicIncidents(store, { web: 10 }, items, 11)[0].state, 'detected')
})
