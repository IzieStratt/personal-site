const $ = (id) => document.getElementById(id)
// server: a private draft (rev says which version we have). published: the post is on the site.
const state = { slug: new URLSearchParams(location.search).get('post') || 'new', server: false, rev: undefined, published: false }

async function api(method, url, body, raw) {
  const res = await fetch(url, {
    method,
    headers: { 'x-blog': '1', ...(body && !raw ? { 'content-type': 'application/json' } : {}) },
    body: body ? (raw ? body : JSON.stringify(body)) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  if (res.status === 401) showSignin('your sign-in ran out. sign in again.')
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { rev: data.rev })
  return data
}

const postJson = (url, body) => api('POST', url, body || {})

function showSignin(message) {
  $('app').hidden = true
  $('signout').hidden = true
  $('signin').hidden = false
  if (message) $('signin-status').textContent = message
}

// only the izie account gets in (src/blog/blog-admin.js). the server checks everything; this only shows or hides the editor.
async function boot() {
  const st = await fetch('/api/auth/status', { headers: { 'x-blog': '1' } }).then((r) => r.json())
  if (!st.signedIn) return showSignin(st.account ? 'that account cannot write here.' : '')
  $('signin').hidden = true
  $('app').hidden = false
  $('signout').hidden = false
  await init()
}

$('signout').addEventListener('click', async () => { await postJson('/api/auth/logout').catch(() => {}); location.reload() })

const nowLocal = () => {
  const d = new Date()
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset())
  return d.toISOString().slice(0, 16)
}

function status(msg, bad) {
  const el = $('status')
  el.className = bad ? 'bad' : ''
  el.replaceChildren(typeof msg === 'string' ? document.createTextNode(msg) : msg)
}

function viewLink(isDraft) {
  $('heading').textContent = state.slug === 'new' ? 'write' : 'edit'
  $('delete').hidden = state.slug === 'new'
  $('view').hidden = state.slug === 'new'
  $('view').href = isDraft ? `/draft/${state.slug}` : `/post/${state.slug}/`
  $('view').textContent = isDraft ? 'view draft' : 'view post'
}

function fill(p) {
  state.slug = p.slug || 'new'
  state.server = !!p.server
  state.rev = p.rev
  state.published = !!p.slug && !p.draft
  $('title').value = p.title || ''
  $('tags').value = (p.tags || []).join(', ')
  $('date').value = (p.date || nowLocal()).slice(0, 16)
  $('body').value = p.body || ''
  // new posts start as drafts, so nothing is public until you press publish
  $('draft').checked = !p.slug || !!p.draft
  document.querySelector(`#post-comments input[value="${p.comments || ''}"]`).checked = true
  viewLink(!!p.draft)
}

async function loadList() {
  const posts = await api('GET', '/api/posts')
  const tags = new Set(posts.flatMap((p) => p.tags))
  $('known-tags').replaceChildren(...[...tags].map((t) => Object.assign(document.createElement('option'), { value: t })))
  $('posts').replaceChildren(...posts.map((p) => {
    const li = document.createElement('li')
    const a = document.createElement('a')
    a.href = `?post=${p.slug}`
    a.textContent = p.title
    if (p.draft) a.className = 'draft'
    const time = document.createElement('time')
    time.textContent = p.date.slice(0, 10)
    li.append(time, a)
    return li
  }))
}

// one save at a time: a second one would carry the old rev and look like a conflict
let saving = null
function save(e) {
  e?.preventDefault()
  saving ??= doSave().finally(() => (saving = null))
  return saving
}

async function doSave() {
  $('save').disabled = true
  const draft = $('draft').checked
  status('saving...')
  try {
    const r = await api('PUT', `/api/posts/${state.slug}`, {
      title: $('title').value, tags: $('tags').value, date: $('date').value,
      draft, comments: document.querySelector('#post-comments input:checked').value, body: $('body').value, rev: state.rev,
    })
    if (state.slug === 'new') history.replaceState(null, '', `?post=${r.slug}`)
    state.slug = r.slug
    state.server = !!r.server
    state.rev = r.rev
    state.published = !draft
    viewLink(draft)
    status(r.server ? 'draft saved privately. only you can see it.'
      : `saved as commit ${r.commit}. the site rebuilds in a few minutes, and new links get archived then.${r.warning ? ` ${r.warning}` : ''}`)
    loadList()
    return true
  } catch (err) {
    if (err.rev) state.rev = err.rev
    status(err.message, true)
    return false
  } finally {
    $('save').disabled = false
  }
}

async function attach(files) {
  const ta = $('body')
  // files for a draft are kept private with it, so it has to be saved (and have a title) first
  if (!state.server && !state.published && $('draft').checked) {
    if (!$('title').value.trim()) return status('give the post a title first, so the draft and its files can be saved privately', true)
    if (!await save()) return
  }
  const to = state.server ? `/api/drafts/${state.slug}/files` : '/api/upload'
  for (const file of files) {
    status(`uploading ${file.name}...`)
    try {
      const r = await api('POST', `${to}?name=${encodeURIComponent(file.name)}`, file, true)
      const at = ta.selectionEnd ?? ta.value.length
      const text = `${at && ta.value[at - 1] !== '\n' ? '\n\n' : ''}${r.markdown}\n\n`
      ta.setRangeText(text, at, at, 'end')
      status(`attached ${r.name}`)
    } catch (err) {
      status(`${file.name}: ${err.message}`, true)
    }
  }
}

$('form').addEventListener('submit', save)
$('attach').addEventListener('click', () => $('file').click())
$('file').addEventListener('change', (e) => { attach([...e.target.files]); e.target.value = '' })
$('body').addEventListener('paste', (e) => {
  const files = [...e.clipboardData.files]
  if (files.length) { e.preventDefault(); attach(files.map((f, i) => (f.name === 'image.png' ? new File([f], `pasted-${Date.now()}-${i}.png`, { type: f.type }) : f))) }
})
for (const ev of ['dragenter', 'dragover']) $('body').addEventListener(ev, (e) => { e.preventDefault(); $('body').classList.add('drop') })
for (const ev of ['dragleave', 'drop']) $('body').addEventListener(ev, () => $('body').classList.remove('drop'))
$('body').addEventListener('drop', (e) => { e.preventDefault(); attach([...e.dataTransfer.files]) })
document.addEventListener('keydown', (e) => { if ((e.metaKey || e.ctrlKey) && e.key === 's') save(e) })
// publish = save, then commit the blog's files with the post's title as the message, then push
$('publish').addEventListener('click', async () => {
  if (!$('title').value.trim()) return status('give the post a title first', true)
  const { branch } = await api('GET', '/api/git').catch(() => ({ branch: '' }))
  const live = branch === 'main' ? ' (this goes live on the site)' : ''
  if (!confirm(`publish "${$('title').value.trim()}" to ${branch || 'main'}?${live}`)) return
  $('publish').disabled = true
  try {
    await saving
    // saving with draft off commits the post (and a draft's attachments); GitHub then deploys it
    // and the blog-build workflow builds the pages
    const was = $('draft').checked
    $('draft').checked = false
    if (!await save()) $('draft').checked = was
  } catch (err) {
    status(err.message, true)
  } finally {
    $('publish').disabled = false
  }
})
$('delete').addEventListener('click', async () => {
  const what = state.server ? 'the draft and its attached files are removed' : `${state.published ? 'removes the post from the site; ' : ''}its files and archives stay in /cdn`
  if (!confirm(`delete "${$('title').value}"? (${what})`)) return
  await api('DELETE', `/api/posts/${state.slug}`)
  location.href = '/admin/'
})

async function init() {
  await loadList()
  fill(state.slug === 'new' ? {} : await api('GET', `/api/posts/${state.slug}`).catch((e) => (status(e.message, true), {})))
  loadComments()
}
boot().catch((e) => showSignin(e.message))

// comments: held ones first, then everything else. emails are shown here only, never on the site.
async function loadComments() {
  const note = $('comments-status')
  try {
    pick((await api('GET', '/api/moderation/mode')).mode)
    const w = (await api('GET', '/api/moderation/who')).who
    for (const r of document.querySelectorAll('#who input')) r.checked = r.value === w
    const rows = await api('GET', '/api/moderation/comments')
    rows.sort((a, b) => (b.status === 'pending') - (a.status === 'pending'))
    note.textContent = rows.length ? `${rows.filter((c) => c.status === 'pending').length} waiting for you` : 'no comments yet'
    $('moderation').replaceChildren(...rows.map((c) => {
      const li = document.createElement('li')
      li.className = c.status
      const meta = document.createElement('p')
      meta.className = 'meta'
      meta.textContent = `${c.name}${c.account ? ` (@${c.account})` : ''} · ${c.site || c.email || 'no contact'} · ${c.created.slice(0, 10)} · on ${c.post} · ${c.status}${c.parent ? ' · a reply' : ''}`
      const body = document.createElement('p')
      body.className = 'body'
      body.textContent = c.body
      const actions = document.createElement('div')
      actions.className = 'actions'
      const act = (label, fn) => {
        const b = document.createElement('button')
        b.type = 'button'
        b.textContent = label
        b.addEventListener('click', async () => {
          b.disabled = true
          try { await fn(); await loadComments() } catch (e) { note.textContent = e.message; b.disabled = false }
        })
        actions.append(b)
      }
      if (c.status !== 'approved') act('approve', () => api('PUT', `/api/moderation/comments/${c.id}`, { status: 'approved' }))
      if (c.status !== 'hidden') act('hide', () => api('PUT', `/api/moderation/comments/${c.id}`, { status: 'hidden' }))
      act('delete', () => confirm('delete this comment and its replies?') ? api('DELETE', `/api/moderation/comments/${c.id}`) : null)
      const post = document.createElement('a')
      post.href = `/post/${c.post}/`
      post.target = '_blank'
      post.textContent = 'view post'
      actions.append(post)
      li.append(meta, body, actions)
      return li
    }))
  } catch (e) {
    note.textContent = `couldn't load comments: ${e.message}`
  }
}

// a dropdown of our own (the native one pops open at the wrong size): button + listbox, arrow keys, Esc to close
const dd = { button: $('mode'), list: $('mode-list'), options: [...$('mode-list').children], value: 'review', active: 0 }

function pick(value) {
  const i = Math.max(0, dd.options.findIndex((o) => o.dataset.value === value))
  dd.value = dd.options[i].dataset.value
  dd.button.textContent = dd.options[i].textContent
  for (const o of dd.options) o.setAttribute('aria-selected', String(o === dd.options[i]))
}

function highlight(i) {
  dd.active = (i + dd.options.length) % dd.options.length
  dd.options.forEach((o, n) => o.classList.toggle('active', n === dd.active))
  dd.list.setAttribute('aria-activedescendant', dd.options[dd.active].id)
}

function openMenu() {
  dd.list.hidden = false
  dd.button.setAttribute('aria-expanded', 'true')
  highlight(dd.options.findIndex((o) => o.dataset.value === dd.value))
  dd.list.focus()
}

function closeMenu(refocus = true) {
  dd.list.hidden = true
  dd.button.setAttribute('aria-expanded', 'false')
  if (refocus) dd.button.focus()
}

async function choose(i) {
  closeMenu()
  const value = dd.options[i].dataset.value
  if (value === dd.value) return
  const before = dd.value
  pick(value)
  try { await api('PUT', '/api/moderation/mode', { mode: value }); $('comments-status').textContent = 'saved' } catch (e) { pick(before); $('comments-status').textContent = e.message }
}

dd.button.addEventListener('click', () => (dd.list.hidden ? openMenu() : closeMenu()))
dd.button.addEventListener('keydown', (e) => {
  if (['ArrowDown', 'ArrowUp'].includes(e.key)) { e.preventDefault(); openMenu() }
})
dd.list.addEventListener('keydown', (e) => {
  const keys = { ArrowDown: () => highlight(dd.active + 1), ArrowUp: () => highlight(dd.active - 1), Home: () => highlight(0), End: () => highlight(dd.options.length - 1), Enter: () => choose(dd.active), ' ': () => choose(dd.active), Escape: () => closeMenu(), Tab: () => closeMenu(false) }
  if (keys[e.key]) { if (e.key !== 'Tab') e.preventDefault(); keys[e.key]() }
})
dd.list.addEventListener('click', (e) => { const i = dd.options.indexOf(e.target.closest('[role=option]')); if (i >= 0) choose(i) })
dd.list.addEventListener('mousemove', (e) => { const i = dd.options.indexOf(e.target.closest('[role=option]')); if (i >= 0 && i !== dd.active) highlight(i) })
document.addEventListener('click', (e) => { if (!dd.list.hidden && !e.target.closest('.dropdown')) closeMenu(false) })
$('reload-comments').addEventListener('click', loadComments)

document.querySelectorAll('#who input').forEach((r) => r.addEventListener('change', async () => {
  try { await api('PUT', '/api/moderation/who', { who: r.value }); $('comments-status').textContent = 'saved' } catch (e) { $('comments-status').textContent = e.message; loadComments() }
}))
