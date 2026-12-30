// node --test src/blog/comment-filter.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { commentProblem, hasBlockedPhrase, hasBlockedWord } from './comment-filter.js'
import { handleComments } from './comments.js'

const rot13 = (s) => s.replace(/[a-z]/g, (c) => String.fromCharCode((c.charCodeAt(0) - 84) % 26 + 97))
const check = (body, name = 'blob') => commentProblem({ name, body, site: 'example.com' })

test('blocks slurs, including stretched, spaced and leetspeak versions', () => {
  for (const w of ['avttre', 'avttn', 'snttbg', 'snt', 'genaal', 'ergneq', 'xvxr', 'puvax', 'fcvp', 'jrgonpx', 'tbbx', 'pbba', 'ergneqrq', 'snttbgl']) {
    const decoded = rot13(w.toLowerCase())
    assert.ok(hasBlockedWord(`you ${decoded} lol`), decoded)
    assert.ok(hasBlockedWord(decoded.toUpperCase()), decoded.toUpperCase())
    assert.ok(hasBlockedWord(decoded.split('').join(' ')), 'single spaces between letters')
    assert.ok(hasBlockedWord(decoded.split('').join('   ')), 'multiple spaces between letters')
    assert.ok(hasBlockedWord(decoded.split('').join('.')), 'punctuation between letters')
  }
  assert.ok(hasBlockedWord(rot13('s nttbg')), 'slur separated after its first letter')
  assert.ok(hasBlockedWord(rot13('sttbg')), 'slur with an omitted vowel')
})

test('keeps targeted self-harm language blocked as a separate rule', () => {
  for (const phrase of ['xlf', 'xvyy lbhefrys']) {
    const text = rot13(phrase)
    assert.equal(hasBlockedWord(text), false)
    assert.equal(hasBlockedPhrase(text), true)
    assert.match(check(text), /tells someone to hurt themselves/)
  }
})

test('allows swearing in comments, names and domains', () => {
  for (const body of ['damn, hell, crap, shit, fuck', 'motherfucker and bullshit', 'sh1t, f u c k, a$$', 'this   is fine, really?!', 'a  b   c d', 'n i c e', 'b-u-n-n-y', 'h.e.l.l.o']) {
    assert.equal(check(body), null, body)
  }
  assert.equal(commentProblem({ name: 'fuck', body: 'meow', site: 'example.com' }), null)
  assert.equal(commentProblem({ name: 'blob', body: 'meow', site: 'shit.com' }), null)
})

test('leaves ordinary comments alone', () => {
  for (const body of ['meow', 'Meowwwww', 'no', ':3c', 'bunny', 'Scunthorpe class assessment', 'Niger, shiitake, Dickens, cockpit', 'i am a lesbian and gay and queer', 'a b c d', "';DROP TABLE blogs --", '> meow\n\n- 1+1=2\n- 2+2=4', 'see https://a.com and www.b.com', 'meow '.repeat(10), '-'.repeat(20), 'damn, hell, crap', 'spice, raccoon, cocoon, peacock', 'i got 455 and 5417 points', 'b-u-n-n-y', 'h.e.l.l.o']) {
    assert.equal(check(body), null, body)
  }
})

test('blocks spam shapes', () => {
  assert.match(check('https://a.com https://b.com https://c.com'), /more than 2 links/)
  assert.match(check('a'.repeat(31)), /one character repeated/)
  assert.match(check('!'.repeat(200)), /one character repeated/)
  assert.match(check('buy '.repeat(15)), /one word repeated/)
  assert.match(check(Array.from({ length: 41 }, (_, i) => `line ${i}`).join('\n')), /more than 40 lines/)
  assert.match(check('hi', rot13('snttbgl')), /that name/)
})

// domain ownership reads the public suffix list through the Workers cache
globalThis.caches ??= { default: { match: async () => new Response('com') } }

// the real handler against a stand-in database: a rejected comment is never stored
const env = (inserts) => {
  let inserted = null
  return {
    ASSETS: { fetch: async () => new Response('<meta name="comments" content="default">') },
    COMMENTS: { prepare: (sql) => ({
      bind(...args) { this.args = args; return this },
      first: async function () {
        if (sql.includes("'mode'")) return 'open'
        if (sql.includes("'who'")) return 'anyone'
        if (sql.includes('RETURNING id')) {
          inserted = { id: 42, deleteTokenHash: this.args.at(-1) }
          inserts.push(this.args)
          return { id: 42 }
        }
        return null
      },
      all: async () => ({ results: [] }),
      run: async function () {
        if (sql.startsWith('UPDATE comments SET status')) {
          const [id, accountId, accountMatch, tokenHash, tokenMatch] = this.args
          const authorized = id === 42 && ((accountId && accountId === accountMatch) || (tokenHash && tokenHash === tokenMatch && tokenHash === inserted?.deleteTokenHash))
          if (authorized) inserted = { ...inserted, deleted: true }
          return { meta: { changes: authorized ? 1 : 0 } }
        }
      },
    }) },
  }
}
async function post(body, inserts, database = env(inserts)) {
  const url = new URL('https://blog.izie.top/api/comments')
  const res = await handleComments(new Request(url, { method: 'POST', headers: { origin: url.origin }, body: JSON.stringify({ post: 'meow', name: 'blob', contact: 'blob.com', body }) }), database, url)
  return [res.status, await res.json()]
}

test('the comment api rejects slurs and self-harm language, but stores profanity', async () => {
  const inserts = []
  const [slurStatus, slurData] = await post(rot13('snttbg'), inserts)
  assert.equal(slurStatus, 400)
  assert.equal(slurData.error, "couldn't post your comment, it has a slur in it. your text is still here, reword it and try again.")
  assert.equal(inserts.length, 0)

  for (const evasion of [rot13('s nttbg'), rot13('sttbg')]) {
    const [status, data] = await post(evasion, inserts)
    assert.equal(status, 400)
    assert.match(data.error, /slur/)
  }
  assert.equal(inserts.length, 0)

  const [phraseStatus, phraseData] = await post(rot13('xlf'), inserts)
  assert.equal(phraseStatus, 400)
  assert.equal(phraseData.error, "couldn't post your comment, it tells someone to hurt themselves. your text is still here, reword it and try again.")
  assert.equal(inserts.length, 0)

  const [swearStatus, swearData] = await post('damn, hell, crap, shit, fuck', inserts)
  assert.equal(swearStatus, 200)
  assert.equal(swearData.ok, true)
  assert.equal(swearData.status, 'approved')
  assert.equal(swearData.id, 42)
  assert.match(swearData.deleteToken, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(inserts.length, 1)
})

test('comment deletion requires the one-time capability and scrubs the comment', async () => {
  const inserts = []
  const db = env(inserts)
  const url = new URL('https://blog.izie.top/api/comments')
  const [, posted] = await post('meow', inserts, db)
  const remove = async (token) => handleComments(new Request(url, {
    method: 'DELETE', headers: { origin: url.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ id: posted.id, token }),
  }), db, url)
  const denied = await remove('wrong-token')
  assert.equal(denied.status, 404)
  assert.deepEqual(await denied.json(), { error: 'that comment is gone, or it is not yours' })
  const deleted = await remove(posted.deleteToken)
  assert.equal(deleted.status, 200)
  assert.deepEqual(await deleted.json(), { ok: true })
})
