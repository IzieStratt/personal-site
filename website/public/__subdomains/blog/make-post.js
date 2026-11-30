// "make post" link on the front page: shown only when the izie account is signed in.
// The server decides what that account can do (src/blog/blog-admin.js); this only decides whether to show the link.
(() => {
  const link = document.getElementById('make-post')
  if (!link) return
  fetch('/api/auth/status', { headers: { 'x-blog': '1' }, credentials: 'same-origin' })
    .then((r) => (r.ok ? r.json() : null))
    .then((s) => { if (s?.izie) link.hidden = false })
    .catch(() => {})
})()
