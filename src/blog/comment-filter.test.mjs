// node --test src/blog/comment-filter.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { commentProblem, hasBlockedWord } from './comment-filter.js'
import { handleComments } from './comments.js'

const rot13 = (s) => s.replace(/[a-z]/g, (c) => String.fromCharCode((c.charCodeAt(0) - 84) % 26 + 97))
const check = (body, name = 'blob') => commentProblem({ name, body, site: 'example.com' })

test('blocks swearing and slurs, including the usual dodges', () => {
  for (const w of ['shpx', 'Shpxvat', 'zbgureshpxre', 'fu1g', 'ohyyfuvg', 'fuuuvg!', 's h p x', 's.h.p.x', 'n$$ubyr', 'ovgpurf', 'avttre', 'snttbg', 'ergneqrq', 'xlf', 'xvyy lbhefrys']) {
    assert.ok(hasBlockedWord(`you ${rot13(w.toLowerCase())} lol`), rot13(w.toLowerCase()))
    assert.ok(hasBlockedWord(rot13(w.toLowerCase()).toUpperCase()), rot13(w.toLowerCase()).toUpperCase())
  }
})

test('leaves ordinary comments alone', () => {
  for (const body of ['meow', 'Meowwwww', 'no', ':3c', 'bunny', 'Scunthorpe class assessment', 'Niger, shiitake, Dickens, cockpit', 'i am a lesbian and gay and queer', 'a b c d', "';DROP TABLE blogs --", '> meow\n\n- 1+1=2\n- 2+2=4', 'see https://a.com and www.b.com', 'meow '.repeat(10), '-'.repeat(20), 'damn, hell, crap', 'spice, raccoon, cocoon, peacock', 'i got 455 and 5417 points']) {
    assert.equal(check(body), null, body)
  }
})

test('blocks spam shapes', () => {
  assert.match(check('https://a.com https://b.com https://c.com'), /more than 2 links/)
  assert.match(check('a'.repeat(31)), /one character repeated/)
  assert.match(check('!'.repeat(200)), /one character repeated/)
  assert.match(check('buy '.repeat(15)), /one word repeated/)
  assert.match(check(Array.from({ length: 41 }, (_, i) => `line ${i}`).join('\n')), /more than 40 lines/)
  assert.match(check('hi', rot13('fuvgurnq')), /that name/)
})

// domain ownership reads the public suffix list through the Workers cache
globalThis.caches ??= { default: { match: async () => new Response('com') } }

// the real handler against a stand-in database: a rejected comment is never stored
const env = (inserts) => ({
  ASSETS: { fetch: async () => new Response('<meta name="comments" content="default">') },
  COMMENTS: { prepare: (sql) => ({
    bind(...args) { this.args = args; return this },
    first: async () => (sql.includes("'mode'") ? 'open' : sql.includes("'who'") ? 'anyone' : null),
    all: async () => ({ results: [] }),
    run: async function () { if (sql.startsWith('INSERT INTO comments')) inserts.push(this.args) },
  }) },
})
async function post(body, inserts) {
  const url = new URL('https://blog.izie.top/api/comments')
  const res = await handleComments(new Request(url, { method: 'POST', headers: { origin: url.origin }, body: JSON.stringify({ post: 'meow', name: 'blob', contact: 'blob.com', body }) }), env(inserts), url)
  return [res.status, await res.json()]
}

test('the comment api rejects with a message and stores nothing', async () => {
  const inserts = []
  const [status, data] = await post(rot13('shpx'), inserts)
  assert.equal(status, 400)
  assert.equal(data.error, "couldn't post your comment, it has a slur or swear word in it. your text is still here, reword it and try again.")
  assert.equal(inserts.length, 0)
  assert.deepEqual(await post('meow', inserts), [200, { ok: true, status: 'approved' }])
  assert.equal(inserts.length, 1)
})
