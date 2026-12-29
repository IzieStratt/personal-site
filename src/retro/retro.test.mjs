import assert from 'node:assert/strict'
import test from 'node:test'
import { handleRetro, isRetroFilePath } from './retro.js'

const env = { ASSETS: { fetch: async () => new Response('app', { headers: { 'content-type': 'text/html' } }) } }
const get = (path, init = {}) => handleRetro(new Request(`https://retro.izie.top${path}`, init), env, new URL(`https://retro.izie.top${path}`))

test('signed-out visitors are sent to sign in and get no files', async () => {
  const page = await get('/', { headers: { accept: 'text/html' } })
  assert.equal(page.status, 302)
  assert.match(page.headers.get('location'), /^https:\/\/account\.izie\.top\/\?next=/)
  assert.equal((await get('/assets/index.js')).status, 404)
  assert.equal((await get('/_pass?t=wrong')).status, 404)
})

test('build files are blocked on every other route', () => {
  for (const p of ['/__subdomains/retro/', '/__subdomains/%72etro/index.html', '/__subdomains%2Fretro%2Findex.html', '/..%2Fretro/index.html']) assert.ok(isRetroFilePath(p), p)
  for (const p of ['/retro', '/blog/retro-games', '/__subdomains/vs/']) assert.ok(!isRetroFilePath(p), p)
})
