// What a blog comment isn't allowed to be (used by comments.js). All local, no outside calls.
// Each problem returns the message the commenter sees; null means fine.
const MAX = { links: 2, lines: 40, sameChar: 30, sameWord: 15 }

// The word lists are rot13 so the repo and its search results don't spell them out.
const rot13 = (s) => s.replace(/[a-z]/g, (c) => String.fromCharCode((c.charCodeAt(0) - 84) % 26 + 97))
const words = (s) => rot13(s).split(' ')

// whole words only, so "Scunthorpe", "class", "Niger" and "shiitake" are fine. a letter may be
// stretched ("shiiit") but never dropped. words like gay, queer and lesbian are deliberately not here.
const stretch = (word) => word.replace(/(.)\1*/g, (run, c) => `${c}{${run.length},}`)
const rule = (stems, before, after) => new RegExp(`^${before}(?:${words(stems).map(stretch).join('|')})${after}$`)
const BLOCKED = [
  // slurs
  rule('avttre avttn snttbg snt genaal ergneq xvxr puvax fcvp jrgonpx tbbx pbba', '', '(?:s|f)?'),
  rule('ergneqrq snttbgl', '', ''),
  // swearing
  rule('shpx', '(?:mother|cluster)?', '(?:s|ed|er|ers|ing|in|off|wit|head)?'),
  rule('fuvg', '(?:bull|dip|horse)?', '(?:s|ty|ting|ted|ter|head|post)?'),
  rule('ovgpu phag juber fyhg nffubyr', '', '(?:s|es|y|ing|ed)?'),
]
const PHRASES = [/\bkys\b/, /\bkill (?:yo)?ur ?self\b/]

// lowercase, strip accents and invisible characters, undo sh1t / a$$ / f u c k
function normalize(text) {
  const leet = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's' }
  return text
    .normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\S+/g, (chunk) => /[a-z]/.test(chunk) ? chunk.replace(/!(?=[a-z])/g, 'i').replace(/[013457@$]/g, (c) => leet[c]) : chunk)
    .replace(/(?<![a-z])[a-z](?:[ .\-_*][a-z](?![a-z])){2,}/g, (spaced) => spaced.replace(/[^a-z]/g, ''))
}

export function hasBlockedWord(text) {
  const clean = normalize(text)
  return PHRASES.some((p) => p.test(clean)) || clean.split(/[^a-z]+/).some((w) => BLOCKED.some((r) => r.test(w)))
}

const sorry = (why) => `couldn't post your comment, ${why}`
const kept = 'your text is still here'

export function commentProblem({ name, body, site }) {
  if (hasBlockedWord(name)) return sorry(`that name has a slur or swear word in it. ${kept}, pick another name and try again.`)
  if (site && hasBlockedWord(site.replace(/[.-]/g, ' '))) return sorry(`that domain has a slur or swear word in it. ${kept}, use another one and try again.`)
  if (hasBlockedWord(body)) return sorry(`it has a slur or swear word in it. ${kept}, reword it and try again.`)
  if ((body.match(/\b(?:https?:\/\/|www\.)\S+/gi)?.length ?? 0) > MAX.links) return sorry(`it has more than ${MAX.links} links. ${kept}, take some out and try again.`)
  if (new RegExp(`(\\S)\\1{${MAX.sameChar},}`, 'u').test(body.replace(/https?:\/\/\S+/g, ''))) {
    return sorry(`it has one character repeated over and over. ${kept}, shorten that bit and try again.`)
  }
  if (new RegExp(`(?<!\\S)(\\S+)(?:\\s+\\1){${MAX.sameWord - 1},}(?!\\S)`, 'iu').test(body)) {
    return sorry(`it has one word repeated over and over. ${kept}, trim it down and try again.`)
  }
  if (body.split('\n').length > MAX.lines) return sorry(`it has more than ${MAX.lines} lines. ${kept}, shorten it and try again.`)
  return null
}
