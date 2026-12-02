// node --test scripts/test_lostfm_huddlefm.mjs
// Request bodies copied from ingoau/huddlefm src/scrobbling.ts (listenBrainz(): submit-listens payloads).
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseSubmission } from '../src/lostfm/lostfm-core.js'

test('huddlefm single listen is accepted', () => {
  const body = JSON.parse(JSON.stringify({
    listen_type: 'single',
    payload: [{ listened_at: 1767225600, track_metadata: { artist_name: 'Radiohead', track_name: 'Creep', release_name: 'Pablo Honey', additional_info: { submission_client: 'HuddleFM', duration_ms: 239000 } } }],
  }))
  const { type, listens } = parseSubmission(body)
  assert.equal(type, 'single')
  assert.deepEqual([listens[0].artist, listens[0].track, listens[0].album, listens[0].listened_at], ['Radiohead', 'Creep', 'Pablo Honey', 1767225600])
  assert.equal(listens[0].player, 'HuddleFM')
})

test('huddlefm now-playing has no listened_at and is accepted', () => {
  const { type, listens } = parseSubmission({
    listen_type: 'playing_now',
    payload: [{ track_metadata: { artist_name: 'Radiohead', track_name: 'Creep', additional_info: { submission_client: 'HuddleFM' } } }],
  })
  assert.equal(type, 'playing_now')
  assert.equal(listens[0].listened_at, null)
})
