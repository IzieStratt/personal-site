// Comment section for a post: loads approved comments, shows them as threads, and posts new ones.
// Comment text is markdown, rendered here with everything escaped first (no raw html, no images).
(() => {
  const root = document.getElementById('comments')
  if (!root) return
  const post = root.dataset.post
  const list = root.querySelector('.comment-list')
  const form = root.querySelector('form')
  const status = root.querySelector('.comment-status')
  const note = root.querySelector('.comment-note')
  const cancel = root.querySelector('.cancel-reply')
  const formHome = form.parentElement
  const field = (name) => form.elements[name]
  let replyTo = null

  const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

  function inline(text) {
    const code = []
    let out = esc(text).replace(/`([^`\n]+)`/g, (_, c) => `\u0000${code.push(c) - 1}\u0000`)
    out = out
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s()]+)\)/g, '<a href="$2" rel="nofollow ugc noopener" target="_blank">$1</a>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?![*\w])/g, '$1<em>$2</em>')
      .replace(/(^|[^_\w])_([^_\n]+)_(?![_\w])/g, '$1<em>$2</em>')
    return out.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${code[i]}</code>`)
  }

  function markdown(src) {
    return src.replace(/\r\n/g, '\n').trim().split(/\n{2,}/).map((block) => {
      const lines = block.split('\n')
      if (lines.every((l) => /^>\s?/.test(l))) return `<blockquote>${inline(lines.map((l) => l.replace(/^>\s?/, '')).join('\n')).replace(/\n/g, '<br>')}</blockquote>`
      if (lines.every((l) => /^[-*]\s+/.test(l))) return `<ul>${lines.map((l) => `<li>${inline(l.replace(/^[-*]\s+/, ''))}</li>`).join('')}</ul>`
      if (lines.every((l) => /^\d+[.)]\s+/.test(l))) return `<ol>${lines.map((l) => `<li>${inline(l.replace(/^\d+[.)]\s+/, ''))}</li>`).join('')}</ol>`
      return `<p>${inline(block).replace(/\n/g, '<br>')}</p>`
    }).join('')
  }

  const day = (iso) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`

  const transientDeletionTokens = {}
  function deletionTokens() {
    try { return { ...transientDeletionTokens, ...(JSON.parse(localStorage.getItem('comment-delete-tokens') || '{}') || {}) } } catch { return { ...transientDeletionTokens } }
  }
  function saveDeletionToken(id, token) {
    transientDeletionTokens[id] = token
    try {
      const tokens = deletionTokens()
      tokens[id] = token
      localStorage.setItem('comment-delete-tokens', JSON.stringify(tokens))
    } catch {}
  }
  function forgetDeletionToken(id) {
    delete transientDeletionTokens[id]
    try {
      const tokens = deletionTokens()
      delete tokens[id]
      localStorage.setItem('comment-delete-tokens', JSON.stringify(tokens))
    } catch {}
  }

  function render(comments) {
    const tokens = deletionTokens()
    const kids = new Map()
    for (const c of comments) {
      const key = c.parent ?? 0
      if (!kids.has(key)) kids.set(key, [])
      kids.get(key).push(c)
    }
    const branch = (parent) => {
      const items = kids.get(parent)
      if (!items) return ''
      return `<ol class="${parent ? 'replies' : 'thread'}">${items.map((c) => `
        <li id="comment-${c.id}">
          <article class="comment">
            ${c.status === 'deleted'
              ? `<header><strong>comment deleted</strong><time datetime="${esc(c.created)}">${day(c.created)}</time></header><div class="text"><p>this comment was deleted by its author.</p></div>`
              : `<header>
                <strong>${esc(c.name)}</strong>${c.account ? ` <span class="acct" title="signed in with an izie account">✓ @${esc(c.account)}</span>` : ''}${c.site ? ` <a class="site" href="https://${esc(c.site)}" rel="nofollow ugc noopener" target="_blank">${esc(c.site)}</a>` : ''}
                <time datetime="${esc(c.created)}">${day(c.created)}</time>
              </header>
              <div class="text">${markdown(c.body)}</div>
              <button type="button" class="reply" data-id="${c.id}" aria-label="reply to ${esc(c.name)}">reply</button>
              ${tokens[c.id] || (me && c.account === me.handle) ? `<button type="button" class="delete" data-id="${c.id}">delete</button>` : ''}`}
          </article>
          ${branch(c.id)}
        </li>`).join('')}</ol>`
    }
    list.innerHTML = branch(0) || '<p class="empty">no comments yet. you could be first!</p>'
  }

  // signed in at account.izie.top: comment as that account, and link only to domains it has verified
  let me = null
  const contactLabel = field('contact').closest('label')
  const contactHelp = root.querySelector('#contact-help')
  const signin = document.createElement('p')
  signin.className = 'hint comment-account'
  form.querySelector('.comment-note').after(signin)
  let picker = null
  function setViewer(viewer, whoCan) {
    me = viewer
    const back = encodeURIComponent(location.href)
    const gated = whoCan === 'verified' && !me?.verified
    if (me) {
      signin.innerHTML = `commenting as <strong>@${esc(me.handle)}</strong> (<a href="https://account.izie.top/">account</a>).`
      field('name').value = me.name
      field('name').readOnly = true
      if (!picker) {
        picker = document.createElement('select')
        picker.name = 'site-pick'
        picker.dataset.fancy = '' // /cdn/dropdown.js gives it the site's own dropdown
        contactLabel.after(picker)
      }
      picker.innerHTML = `<option value="">no link</option>${me.domains.map((d) => `<option>${esc(d)}</option>`).join('')}`
      contactLabel.hidden = true
      contactHelp.textContent = me.domains.length ? 'pick one of your verified domains to show next to your name.' : 'verify a domain on your account to show it next to your name.'
    } else {
      signin.innerHTML = `have an <a href="https://account.izie.top/?next=${back}">izie account</a>? sign in to comment with a verified domain.`
    }
    if (gated) {
      form.hidden = true
      const off = root.querySelector('.comments-off')
      off.hidden = false
      off.innerHTML = me
        ? 'comments are open to verified accounts only. <a href="https://account.izie.top/">verify a domain or link hack club</a> to join in.'
        : `comments are open to verified accounts only. <a href="https://account.izie.top/?next=${back}">sign in or make an account</a> to join in.`
    }
  }

  function setMode(mode) {
    const closed = mode === 'off' || mode === 'locked'
    form.hidden = closed
    const closedNote = root.querySelector('.comments-off')
    closedNote.hidden = !closed
    closedNote.textContent = mode === 'locked' ? 'this post is closed to new comments.' : 'comments are turned off right now.'
    note.textContent = mode === 'review' ? 'comments are read by izie before they show up.' : ''
    root.dataset.mode = mode
  }

  async function load() {
    try {
      const res = await fetch(`/api/comments?post=${encodeURIComponent(post)}`)
      if (!res.ok) throw new Error(res.status)
      const data = await res.json()
      setMode(data.mode)
      if (data.mode !== 'off' && data.mode !== 'locked') setViewer(data.viewer, data.who)
      else me = data.viewer
      render(data.comments)
    } catch {
      list.innerHTML = '<p class="empty">comments are not available right now.</p>'
      form.hidden = true
    }
  }

  function moveForm(under) {
    replyTo = under?.dataset.id ?? null
    if (under) under.closest('.comment').after(form)
    else formHome.append(form)
    cancel.hidden = !under
    form.querySelector('h3').textContent = under ? `reply to ${under.getAttribute('aria-label').slice(9)}` : 'leave a comment'
    field('body').focus()
  }

  root.addEventListener('click', async (e) => {
    const deleteBtn = e.target.closest('button.delete, button.delete-pending')
    if (deleteBtn) {
      const id = deleteBtn.dataset.id
      if (!window.confirm('delete your comment? replies will stay in the thread.')) return
      deleteBtn.disabled = true
      try {
        const res = await fetch('/api/comments', {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id, token: deletionTokens()[id] }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(data.error || "couldn't delete your comment. try again.")
        forgetDeletionToken(id)
        status.className = 'comment-status'
        status.textContent = 'your comment was deleted.'
        await load()
      } catch (err) {
        status.className = 'comment-status bad'
        status.textContent = err.message
        deleteBtn.disabled = false
      }
      return
    }
    const btn = e.target.closest('button.reply')
    if (btn) moveForm(btn)
  })
  cancel.addEventListener('click', () => moveForm(null))

  try {
    field('name').value = localStorage.getItem('comment-name') || ''
    field('contact').value = localStorage.getItem('comment-contact') || ''
  } catch {}

  // the same rules the server enforces (src/blog/comments.js), checked here first so mistakes show up right away.
  // the server still checks everything again; this is only for convenience.
  const looksLikeEmail = (v) => v.length <= 254 && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/.test(v)
  const looksLikeDomain = (v) => /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(v.replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0])
  function problem() {
    const name = field('name').value.trim()
    const contact = field('contact').value.trim()
    const body = field('body').value.trim()
    if (!name || name.length > 40) return ['name', 'add a name (40 characters or fewer)']
    if (me) return !body || body.length > 2000 ? ['body', 'write a comment (2000 characters or fewer)'] : null
    if (!contact.includes('@') ? !looksLikeDomain(contact.toLowerCase()) : !looksLikeEmail(contact.toLowerCase())) {
      return ['contact', contact.includes('@') ? "that email address doesn't look right" : 'add a website domain (like example.com) or an email address']
    }
    if (!body || body.length > 2000) return ['body', 'write a comment (2000 characters or fewer)']
    return null
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    for (const el of form.elements) el.removeAttribute?.('aria-invalid')
    const bad = problem()
    if (bad) {
      field(bad[0]).setAttribute('aria-invalid', 'true')
      status.className = 'comment-status bad'
      status.textContent = bad[1]
      field(bad[0]).focus()
      return
    }
    const send = form.querySelector('button[type=submit]')
    send.disabled = true
    status.className = 'comment-status'
    status.textContent = 'sending...'
    try {
      const res = await fetch('/api/comments', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          post, parent: replyTo,
          name: field('name').value, contact: me ? picker.value : field('contact').value,
          body: field('body').value, website: field('website').value,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || "couldn't post your comment. your text is still here, try again.")
      try {
        localStorage.setItem('comment-name', field('name').value)
        if (!me) localStorage.setItem('comment-contact', field('contact').value)
      } catch {}
      if (data.id && data.deleteToken) saveDeletionToken(data.id, data.deleteToken)
      field('body').value = ''
      moveForm(null)
      status.textContent = data.status === 'approved' ? 'posted!' : ''
      if (data.status !== 'approved') {
        status.append(document.createTextNode('thanks! it will show up once izie has read it. '))
        const remove = document.createElement('button')
        remove.type = 'button'
        remove.className = 'delete-pending'
        remove.dataset.id = data.id
        remove.textContent = 'delete it'
        status.append(remove)
      }
      if (data.status === 'approved') load()
    } catch (err) {
      status.className = 'comment-status bad'
      status.textContent = err.message
    } finally {
      send.disabled = false
    }
  })

  load()
})()
