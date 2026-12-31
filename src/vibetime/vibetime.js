// vibetime — passive AI time tracking, as a SQLite-backed Durable Object.
// A Cloudflare-native port of the Go server (github.com/IzieStratt/vibetime); the Go CLI
// agent talks to this over /vibetime/app/*. Phase 1: accounts + Hack Club login + sync +
// live profile. Phase 2 (submissions + fraud audit) lives in the Go server for now.
import { DurableObject } from 'cloudflare:workers'
import { STREAK_MIN, CAPS, clamp, streaks, dayParts, validTZ, validDate, esc } from './vibetime-core.js'

const SYNC_WINDOW_MIN = 15 // minutes may only be reported while this fresh (anti-backfill)
const MAX_SYNC_MINUTES = 2000 // per /sync request
const MAX_IMPORT_DAYS = 5000 // per /import request
const MAX_SOCKETS_PER_USER = 20
const COMMITMENT_TTL_MS = 7 * 86400000
const DAY = 86400
const HEAT_DAYS = 182

const json = (v, status = 200, headers = {}) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', ...headers } })
const fail = (status, error) => json({ error }, status)

async function sha256hex(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('')
}
function token() {
  const b = new Uint8Array(24)
  crypto.getRandomValues(b)
  return 'vt_' + [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
}
const HANDLE = /^[a-z0-9][a-z0-9_-]{1,31}$/
const SESSION_DAYS = 30 // browser sign-in, only used to manage your own profile
// every read goes through this, so a blocked name never shows even when it keeps syncing
const SHOWN = '(user_id, project) NOT IN (SELECT user_id, project FROM removed_projects)'
const DEVICE = /^[A-Za-z0-9_-]{8,64}$/

export class Vibetime extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, handle TEXT UNIQUE NOT NULL,
        token_sha TEXT UNIQUE NOT NULL, reviewer INTEGER NOT NULL DEFAULT 0, public INTEGER NOT NULL DEFAULT 1,
        created INTEGER NOT NULL, oauth_sub TEXT UNIQUE, email TEXT, slack_id TEXT, verification_status TEXT, ysws_eligible INTEGER);
      CREATE TABLE IF NOT EXISTS commitments (user_id INTEGER NOT NULL, device TEXT NOT NULL, head TEXT NOT NULL,
        count INTEGER NOT NULL, received_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS commitments_dev ON commitments(user_id, device, received_at);
      CREATE TABLE IF NOT EXISTS minutes (user_id INTEGER NOT NULL, device TEXT NOT NULL, project TEXT NOT NULL,
        minute INTEGER NOT NULL, seconds INTEGER NOT NULL, prompts INTEGER NOT NULL DEFAULT 0, ai_lines INTEGER NOT NULL DEFAULT 0,
        human_edits INTEGER NOT NULL DEFAULT 0, hands_on INTEGER NOT NULL DEFAULT 0, steering INTEGER NOT NULL DEFAULT 0,
        watching INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, device, project, minute));
      CREATE INDEX IF NOT EXISTS minutes_user ON minutes(user_id, minute);
      CREATE TABLE IF NOT EXISTS imported (user_id INTEGER NOT NULL, source TEXT NOT NULL, date TEXT NOT NULL,
        project TEXT NOT NULL, seconds INTEGER NOT NULL, PRIMARY KEY (user_id, source, date, project));
      CREATE TABLE IF NOT EXISTS removed_projects (user_id INTEGER NOT NULL, project TEXT NOT NULL,
        PRIMARY KEY (user_id, project));
      CREATE TABLE IF NOT EXISTS board_hidden (user_id INTEGER PRIMARY KEY); -- listed unless in here
      CREATE TABLE IF NOT EXISTS sessions (sha TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL);
    `)
    this.sockets = new Map() // user_id -> Set<WebSocket>
    this.insCache = new Map() // `${uid}|${tz}` -> {at, data}; short-lived, bounds anon /insights cost
  }

  // ---- browser sessions and deleting your own projects
  async startSession(uid) {
    const id = token().slice(3)
    const now = Math.floor(this.now() / 1000)
    this.sql.exec('DELETE FROM sessions WHERE expires < ?', now)
    this.sql.exec('INSERT INTO sessions(sha, user_id, expires) VALUES(?,?,?)', await sha256hex(id), uid, now + SESSION_DAYS * DAY)
    return `vt_session=${id}; Path=/vibetime/app; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * DAY}`
  }
  async sessionUser(req) {
    const id = (req.headers.get('Cookie') || '').match(/(?:^|;\s*)vt_session=([0-9a-f]{48})/)?.[1]
    if (!id) return null
    const row = this.sql.exec('SELECT user_id FROM sessions WHERE sha = ? AND expires >= ?', await sha256hex(id), Math.floor(this.now() / 1000)).toArray()[0]
    return row ? this.userById(row.user_id) : null
  }
  // Every project the user has any time on, all time.
  ownProjects(uid) {
    const list = new Map()
    const add = (project, key, s) => {
      if (!list.has(project)) list.set(project, { project, tracked: 0, imported: 0 })
      list.get(project)[key] = s
    }
    for (const r of this.sql.exec(
      'SELECT project, SUM(s) AS s FROM (SELECT project, minute, MIN(60, SUM(seconds)) AS s FROM minutes WHERE user_id = ? AND ' + SHOWN + ' GROUP BY project, minute) GROUP BY project', uid,
    ).toArray()) add(r.project, 'tracked', r.s)
    for (const [project, s] of Object.entries(this.importedTotals(uid).byProject)) add(project, 'imported', s)
    return [...list.values()].sort((a, b) => b.tracked + b.imported - a.tracked - a.imported)
  }

  // Form posts from the profile page. The Origin check stops other sites (and other izie.top hosts) posting them.
  async manage(request, path) {
    const base = this.env.VIBETIME_PUBLIC_URL
    if (!base || request.headers.get('Origin') !== new URL(base).origin) return fail(403, 'bad origin')
    const user = await this.sessionUser(request)
    if (!user) return fail(401, 'sign in first')
    const back = `${base}/u/${encodeURIComponent(user.handle)}`
    if (path === '/auth/logout') {
      this.sql.exec('DELETE FROM sessions WHERE user_id = ?', user.id)
      return new Response(null, { status: 303, headers: { Location: back, 'Set-Cookie': 'vt_session=; Path=/vibetime/app; Max-Age=0' } })
    }
    const form = await request.formData().catch(() => null)
    if (path === '/leaderboard/visibility') {
      const show = form?.get('show')
      if (show !== '0' && show !== '1') return fail(400, 'bad choice')
      if (show === '1') this.sql.exec('DELETE FROM board_hidden WHERE user_id = ?', user.id)
      else this.sql.exec('INSERT OR IGNORE INTO board_hidden(user_id) VALUES(?)', user.id)
      this.board = null
      return new Response(null, { status: 303, headers: { Location: `${back}#board` } })
    }
    const project = String(form?.get('project') ?? '').trim()
    if (!project || project.length > 200) return fail(400, 'bad project name')
    if (path === '/projects/unblock') {
      this.sql.exec('DELETE FROM removed_projects WHERE user_id = ? AND project = ?', user.id, project)
    } else {
      if (path === '/projects/delete') {
        if (!this.ownProjects(user.id).some((p) => p.project === project)) return fail(404, 'no such project')
        for (const t of ['minutes', 'imported']) this.sql.exec(`DELETE FROM ${t} WHERE user_id = ? AND project = ?`, user.id, project)
      }
      this.sql.exec('INSERT OR IGNORE INTO removed_projects(user_id, project) VALUES(?,?)', user.id, project)
    }
    this.invalidate(user.id)
    this.board = null
    this.notify(user.id)
    return new Response(null, { status: 303, headers: { Location: `${back}#${path === '/projects/delete' ? 'yours' : 'blocked'}` } })
  }

  now() {
    return this.env.VIBETIME_NOW ? new Date(this.env.VIBETIME_NOW) : new Date()
  }

  // ---- accounts
  async userByToken(req) {
    const auth = req.headers.get('Authorization') || ''
    const tok = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    if (!tok) return null
    const row = this.sql.exec('SELECT * FROM users WHERE token_sha = ?', await sha256hex(tok)).toArray()[0]
    return row || null
  }
  userByHandle(handle) {
    return this.sql.exec('SELECT * FROM users WHERE handle = ?', handle).toArray()[0] || null
  }

  async freshHandle(name) {
    let h = (name || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 24)
    if (h.length < 2) h = 'user'
    for (let i = 0; ; i++) {
      const c = i === 0 ? h : `${h}-${i + 1}`
      if (!this.userByHandle(c)) return c
    }
  }

  async makeUser(handle, { reviewer = 0, sub = null, email = null, slack = null, verification = null, eligible = null } = {}) {
    if (!HANDLE.test(handle)) throw new Error('handle must be 2-32 chars of a-z 0-9 _ -')
    const tok = token()
    this.sql.exec(
      'INSERT INTO users(handle, token_sha, reviewer, created, oauth_sub, email, slack_id, verification_status, ysws_eligible) VALUES(?,?,?,?,?,?,?,?,?)',
      handle, await sha256hex(tok), reviewer, Math.floor(this.now() / 1000), sub, email, slack, verification,
      eligible === null ? null : eligible ? 1 : 0,
    )
    return tok
  }

  // ---- sync (live commitments + minute aggregates)
  async sync(user, body) {
    if (!body || typeof body !== 'object') return fail(400, 'bad body')
    if (!DEVICE.test(body.device || '') || (body.head || '').length !== 64) return fail(400, 'bad device or head')
    const minutes = Array.isArray(body.minutes) ? body.minutes : []
    if (minutes.length > MAX_SYNC_MINUTES) return fail(413, 'too many minutes in one sync')
    const now = this.now()
    const nowS = Math.floor(now / 1000)
    this.sql.exec('INSERT INTO commitments(user_id, device, head, count, received_at) VALUES(?,?,?,?,?)',
      user.id, body.device, body.head, clamp(body.count, 0, 1e9), now.getTime())
    this.sql.exec('DELETE FROM commitments WHERE user_id = ? AND received_at < ?', user.id, now.getTime() - COMMITMENT_TTL_MS)
    const oldest = Math.floor((nowS - SYNC_WINDOW_MIN * 60) / 60) * 60
    let accepted = 0, rejected = 0
    for (const m of minutes) {
      if (!m || typeof m !== 'object' || typeof m.project !== 'string' || !m.project || m.project.length > 200 ||
          !Number.isInteger(m.minute) || m.minute % 60 !== 0 || m.minute < oldest || m.minute > nowS) {
        rejected++
        continue
      }
      const sec = clamp(m.seconds, 0, 60)
      // The three attention modes can't sum to more than the minute's real seconds (you can't be
      // hands-on and steering in the same second). Normalize an over-reported split down to sec.
      let ho = clamp(m.hands_on, 0, sec), st = clamp(m.steering, 0, sec), wa = clamp(m.watching, 0, sec)
      const msum = ho + st + wa
      if (msum > sec) { ho = Math.round(ho * sec / msum); st = Math.round(st * sec / msum); wa = Math.max(0, sec - ho - st) }
      this.sql.exec(
        `INSERT INTO minutes(user_id, device, project, minute, seconds, prompts, ai_lines, human_edits, hands_on, steering, watching)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(user_id, device, project, minute) DO UPDATE SET seconds=excluded.seconds, prompts=excluded.prompts,
           ai_lines=excluded.ai_lines, human_edits=excluded.human_edits, hands_on=excluded.hands_on,
           steering=excluded.steering, watching=excluded.watching`,
        user.id, body.device, m.project, m.minute, sec, clamp(m.prompts, 0, CAPS.prompts),
        clamp(m.ai_lines, 0, 10000), clamp(m.human_edits, 0, 10000), ho, st, wa)
      accepted++
    }
    this.invalidate(user.id)
    this.notify(user.id)
    return json({ accepted, rejected })
  }

  blockedProjects(uid) {
    return this.sql.exec('SELECT project FROM removed_projects WHERE user_id = ? ORDER BY project', uid).toArray().map((r) => r.project)
  }

  // ---- stats / insights (cross-device merge, at most 60s per minute)
  insights(user, loc) {
    const now = this.now()
    const parts = dayParts(now, loc)
    const today = parts.start // ms at local midnight today
    const start = today - 29 * 86400000
    const rows = this.sql.exec(
      'SELECT project, minute, seconds, prompts, ai_lines, human_edits, hands_on, steering, watching FROM minutes WHERE user_id = ? AND minute >= ? AND ' + SHOWN,
      user.id, Math.floor((start - 86400000) / 1000),
    ).toArray()
    const perMin = new Map() // minute -> [{project,sec,modes}]
    let prompts = 0, aiLines = 0, humanEdits = 0
    const countPerMin = new Map()
    for (const r of rows) {
      if (r.minute * 1000 < start) continue
      if (!perMin.has(r.minute)) perMin.set(r.minute, [])
      perMin.get(r.minute).push({ project: r.project, sec: r.seconds, modes: [r.hands_on, r.steering, r.watching] })
      const c = countPerMin.get(r.minute) || [0, 0, 0]
      countPerMin.set(r.minute, [c[0] + r.prompts, c[1] + r.ai_lines, c[2] + r.human_edits])
    }
    for (const c of countPerMin.values()) {
      prompts += Math.min(c[0], CAPS.prompts)
      aiLines += Math.min(c[1], CAPS.ai_lines)
      humanEdits += Math.min(c[2], CAPS.human_edits)
    }
    const byDay = new Map(), frac = new Map()
    let total = 0, todaySec = 0, week = 0, prevWeek = 0
    let hands = 0, steer = 0, watch = 0
    const weekStart = Math.floor((today - 6 * 86400000) / 1000), prevStart = Math.floor((today - 13 * 86400000) / 1000)
    for (const [minute, list] of perMin) {
      let sum = 0
      for (const x of list) sum += x.sec
      const capped = Math.min(sum, 60)
      const dayKey = dayParts(new Date(minute * 1000), loc).key
      byDay.set(dayKey, (byDay.get(dayKey) || 0) + capped)
      total += capped
      if (minute >= weekStart) week += capped
      else if (minute >= prevStart) prevWeek += capped
      const scale = sum > 0 ? capped / sum : 0
      for (const x of list) {
        if (sum > 0) frac.set(x.project, (frac.get(x.project) || 0) + x.sec * capped / sum)
        hands += Math.round(x.modes[0] * scale)
        steer += Math.round(x.modes[1] * scale)
        watch += Math.round(x.modes[2] * scale)
      }
    }
    const days = []
    let best = { date: '', seconds: 0 }
    for (let d = new Date(start); +dayParts(d, loc).start <= +today; d = new Date(+d + 86400000)) {
      const key = dayParts(d, loc).key
      const day = { date: key, seconds: byDay.get(key) || 0 }
      days.push(day)
      if (day.seconds > best.seconds) best = day
    }
    const all = this.allDays(user.id, loc, today)
    const [current, longest] = streaks(all)
    for (const d of all) if (d.seconds > best.seconds) best = d
    const projects = {}
    for (const [p, f] of frac) projects[p] = Math.round(f)
    const imp = this.importedTotals(user.id)
    return {
      handle: user.handle, days, heat: all.slice(-HEAT_DAYS), current_streak: current, longest_streak: longest, projects,
      prompts, ai_lines: aiLines, human_edits: humanEdits,
      prompts_per_hour: total > 0 ? prompts / (total / 3600) : 0, best_day: best,
      week_seconds: week, prev_week_seconds: prevWeek,
      hands_on_seconds: hands, steering_seconds: steer, watching_seconds: watch,
      imported: imp.byProject, imported_seconds: imp.total,
    }
  }

  // Every local day from the first tracked minute (at least HEAT_DAYS of them), oldest first.
  allDays(uid, loc, today) {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: loc, year: 'numeric', month: '2-digit', day: '2-digit' })
    const byDay = new Map()
    let first = today - (HEAT_DAYS - 1) * 86400000
    // 15-minute buckets: every real UTC offset is a multiple of 15 minutes, so a bucket never straddles a day.
    for (const r of this.sql.exec(
      'SELECT minute / 900 AS q, SUM(s) AS s FROM (SELECT minute, MIN(60, SUM(seconds)) AS s FROM minutes WHERE user_id = ? AND ' + SHOWN + ' GROUP BY minute) GROUP BY q', uid,
    ).toArray()) {
      const ms = r.q * 900000
      first = Math.min(first, ms)
      const key = day.format(ms)
      byDay.set(key, (byDay.get(key) || 0) + r.s)
    }
    // step through noon UTC so DST never skips or repeats a date
    const end = Date.parse(day.format(today + 43200000) + 'T12:00:00Z')
    const out = []
    for (let t = Date.parse(day.format(first) + 'T12:00:00Z'); t <= end; t += 86400000) {
      const date = new Date(t).toISOString().slice(0, 10)
      out.push({ date, seconds: byDay.get(date) || 0 })
    }
    return out
  }

  // ---- public leaderboard and README badge (public profiles only; imported history never counts)
  leaderboard() {
    const t = Date.now()
    if (this.board && t - this.board.at < 60000) return this.board.data
    const since = Math.floor(this.now() / 1000) - 7 * DAY
    const data = this.sql.exec(
      `SELECT u.handle, SUM(m.s) AS seconds FROM
         (SELECT user_id, minute, MIN(60, SUM(seconds)) AS s FROM minutes WHERE minute >= ? AND ${SHOWN} GROUP BY user_id, minute) m
       JOIN users u ON u.id = m.user_id WHERE u.public = 1 AND u.id NOT IN (SELECT user_id FROM board_hidden) GROUP BY u.id HAVING seconds >= 60
       ORDER BY seconds DESC, u.handle LIMIT 100`, since,
    ).toArray().map((r) => ({ handle: r.handle, seconds: r.seconds }))
    this.board = { at: t, data }
    return data
  }

  badge(user) {
    const since = Math.floor(this.now() / 1000) - 30 * DAY
    const { s } = this.sql.exec(
      'SELECT COALESCE(SUM(s), 0) AS s FROM (SELECT MIN(60, SUM(seconds)) AS s FROM minutes WHERE user_id = ? AND minute >= ? AND ' + SHOWN + ' GROUP BY minute)', user.id, since,
    ).toArray()[0]
    return json({ schemaVersion: 1, label: 'vibetime', message: `${(s / 3600).toFixed(1)} h attended (30d)`, color: '9c2a86' },
      200, { 'cache-control': 'max-age=300' })
  }

  cachedInsights(user, loc) {
    const key = user.id + '|' + loc
    const hit = this.insCache.get(key)
    const t = Date.now()
    if (hit && t - hit.at < 20000) return hit.data
    const data = this.insights(user, loc)
    if (this.insCache.size > 200) this.insCache.clear()
    this.insCache.set(key, { at: t, data })
    return data
  }
  invalidate(uid) {
    for (const k of [...this.insCache.keys()]) if (k.startsWith(uid + '|')) this.insCache.delete(k)
  }

  importedTotals(uid) {
    const byProject = {}
    for (const r of this.sql.exec('SELECT project, SUM(seconds) s FROM imported WHERE user_id = ? AND ' + SHOWN + ' GROUP BY project', uid).toArray())
      byProject[r.project] = r.s
    // Total caps each calendar day at 24h across all sources, so stacking sources can't inflate it.
    let total = 0
    for (const r of this.sql.exec('SELECT date, SUM(seconds) s FROM imported WHERE user_id = ? AND ' + SHOWN + ' GROUP BY date', uid).toArray())
      total += Math.min(r.s, DAY)
    return { byProject, total }
  }

  async importHistory(user, body) {
    if (!body || !/^[a-z0-9_-]{2,32}$/.test(body.source || '')) return fail(400, 'bad source')
    const days = Array.isArray(body.days) ? body.days : []
    if (days.length > MAX_IMPORT_DAYS) return fail(413, 'too many days in one import')
    let ok = 0, bad = 0
    for (const d of days) {
      const sec = Math.floor(Number(d && d.seconds))
      if (!d || !validDate(d.date) || typeof d.project !== 'string' || !d.project || d.project.length > 200 ||
          !Number.isFinite(sec) || sec <= 0) { bad++; continue }
      this.sql.exec('INSERT INTO imported(user_id, source, date, project, seconds) VALUES(?,?,?,?,?) ON CONFLICT(user_id, source, date, project) DO UPDATE SET seconds = excluded.seconds',
        user.id, body.source, d.date, d.project, Math.min(sec, DAY))
      ok++
    }
    this.invalidate(user.id)
    this.notify(user.id)
    return json({ imported: ok, rejected: bad })
  }

  // ---- live updates over WebSocket
  notify(uid) {
    const set = this.sockets.get(uid)
    if (!set || set.size === 0) return
    const u = this.userById(uid)
    if (!u || !u.public) return
    const msg = JSON.stringify(this.insights(u, 'UTC'))
    for (const ws of set) { try { ws.send(msg) } catch {} }
  }
  userById(id) {
    return this.sql.exec('SELECT * FROM users WHERE id = ?', id).toArray()[0] || null
  }

  // ---- HTTP entry (prefix already stripped by the worker: paths start at /)
  async fetch(request) {
    const url = new URL(request.url)
    const p = url.pathname
    const method = request.method
    try {
      if (p === '/healthz') return new Response('ok')
      if (p === '/auth/login' && method === 'GET') return this.oauthStart(url)
      if (p === '/auth/callback' && method === 'GET') return this.oauthCallback(request, url)

      if (p === '/leaderboard' && method === 'GET')
        return new Response(leaderboardHTML(this.leaderboard()), { headers: { 'content-type': 'text/html; charset=utf-8' } })

      let m
      if ((m = p.match(/^\/api\/v1\/users\/([^/]+)\/(stats|insights|live|badge\.json)$/))) {
        let h; try { h = decodeURIComponent(m[1]) } catch { return fail(404, 'no such public user') }
        const user = this.userByHandle(h)
        if (!user || (!user.public && (await this.sessionUser(request))?.id !== user.id)) return fail(404, 'no such public user')
        const loc = url.searchParams.get('tz') || 'UTC'
        if (!validTZ(loc)) return fail(400, 'unknown time zone')
        if (m[2] === 'badge.json') return this.badge(user)
        if (m[2] === 'live') return this.live(request, user)
        const ins = this.cachedInsights(user, loc)
        return m[2] === 'stats'
          ? json({ handle: user.handle, today_seconds: ins.days.at(-1)?.seconds || 0, week_seconds: ins.week_seconds, projects: ins.projects })
          : json(ins)
      }
      if ((m = p.match(/^\/u\/([^/]+)$/))) {
        let h; try { h = decodeURIComponent(m[1]) } catch { return new Response('not found', { status: 404 }) }
        const user = this.userByHandle(h)
        const owner = !!user && (await this.sessionUser(request))?.id === user.id
        if (!user || (!user.public && !owner)) return new Response('not found', { status: 404 })
        return this.profilePage(user, owner)
      }

      if (['/projects/delete', '/projects/block', '/projects/unblock', '/leaderboard/visibility', '/auth/logout'].includes(p) && method === 'POST') return this.manage(request, p)

      // authed
      const user = await this.userByToken(request)
      if (p === '/api/v1/sync' && method === 'POST') {
        if (!user) return fail(401, 'bad token')
        return this.sync(user, await request.json().catch(() => null))
      }
      if (p === '/api/v1/import' && method === 'POST') {
        if (!user) return fail(401, 'bad token')
        return this.importHistory(user, await request.json().catch(() => null))
      }
      if (p === '/api/v1/me' && method === 'POST') {
        if (!user) return fail(401, 'bad token')
        const b = await request.json().catch(() => ({}))
        if (typeof b.public === 'boolean') {
          this.sql.exec('UPDATE users SET public = ? WHERE id = ?', b.public ? 1 : 0, user.id)
          this.board = null
          if (!b.public) {
            const set = this.sockets.get(user.id)
            if (set) { for (const ws of set) { try { ws.close(1000, 'now private') } catch {} } this.sockets.delete(user.id) }
          }
        }
        return json({ ok: true, handle: user.handle })
      }
      // dev-only signup, gated by a secret var (production uses /auth/login)
      if (p === '/api/v1/signup' && method === 'POST') {
        if (this.env.VIBETIME_OPEN_SIGNUP !== 'true') return fail(403, 'signup is via Hack Club login')
        const b = await request.json()
        try {
          const tok = await this.makeUser(b.handle, {})
          return json({ handle: b.handle, token: tok }, 201)
        } catch (e) {
          return fail(400, e.message || 'bad handle')
        }
      }
      return fail(404, 'not found')
    } catch (e) {
      return fail(500, 'internal error')
    }
  }

  // ---- OAuth (Hack Club Auth / OIDC)
  oauthStart(url) {
    const o = this.oauthCfg()
    if (!o) return fail(404, 'login not configured')
    const state = token().slice(3) + (url.searchParams.has('manage') ? '.manage' : '')
    const q = new URLSearchParams({
      response_type: 'code', client_id: o.clientId, redirect_uri: o.redirect,
      scope: 'openid email slack_id verification_status', state, // no 'profile': we don't want anyone's name
    })
    return new Response(null, {
      status: 302,
      headers: {
        Location: `${o.authorize}?${q}`,
        'Set-Cookie': `vt_state=${state}; Path=/vibetime/app/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
      },
    })
  }

  async oauthCallback(request, url) {
    const o = this.oauthCfg()
    if (!o) return fail(404, 'login not configured')
    const manage = (url.searchParams.get('state') || '').endsWith('.manage')
    const failed = (status, message) => signInFailed(o.base, status, message, manage)
    const cookie = (request.headers.get('Cookie') || '').match(/vt_state=([^;]+)/)
    if (!cookie || cookie[1] !== url.searchParams.get('state')) return failed(400, 'That sign-in expired.')
    const code = url.searchParams.get('code')
    if (!code) return failed(400, 'Sign-in was cancelled.')
    const tr = await fetch(o.token, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: o.redirect, client_id: o.clientId, client_secret: o.clientSecret }),
    })
    if (!tr.ok) return failed(502, "Hack Club didn't finish signing you in.")
    const tok = await tr.json()
    if (!tok.access_token) return failed(502, "Hack Club didn't finish signing you in.")
    const ur = await fetch(o.userinfo, { headers: { Authorization: `Bearer ${tok.access_token}` } })
    if (!ur.ok) return failed(502, "Hack Club didn't finish signing you in.")
    const info = await ur.json()
    if (!info.sub) return failed(502, "Hack Club didn't finish signing you in.")
    const apiTok = token()
    const existing = this.sql.exec('SELECT id, handle FROM users WHERE oauth_sub = ?', info.sub).toArray()[0]
    const clearState = 'vt_state=; Path=/vibetime/app/auth; Max-Age=0'
    if (manage) {
      if (!existing) return failed(404, 'There is no vibetime account for that Hack Club login.')
      const headers = new Headers({ Location: `${o.base}/u/${encodeURIComponent(existing.handle)}#yours`, 'cache-control': 'no-store' })
      headers.append('Set-Cookie', clearState)
      headers.append('Set-Cookie', await this.startSession(existing.id))
      return new Response(null, { status: 302, headers })
    }
    let handle
    if (existing) {
      handle = existing.handle
      this.sql.exec('UPDATE users SET token_sha = ?, email = ?, slack_id = ?, verification_status = ?, ysws_eligible = ? WHERE oauth_sub = ?',
        await sha256hex(apiTok), info.email || null, info.slack_id || null, info.verification_status || null,
        info.ysws_eligible == null ? null : info.ysws_eligible ? 1 : 0, info.sub)
    } else {
      // handles are public, so never the name/nickname claims (real names); no username means user, user-2, ...
      handle = await this.freshHandle(info.preferred_username)
      this.sql.exec('INSERT INTO users(handle, token_sha, created, oauth_sub, email, slack_id, verification_status, ysws_eligible) VALUES(?,?,?,?,?,?,?,?)',
        handle, await sha256hex(apiTok), Math.floor(this.now() / 1000), info.sub, info.email || null, info.slack_id || null,
        info.verification_status || null, info.ysws_eligible == null ? null : info.ysws_eligible ? 1 : 0)
    }
    const headers = new Headers({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    headers.append('Set-Cookie', clearState)
    headers.append('Set-Cookie', await this.startSession(this.userByHandle(handle).id))
    return new Response(tokenPage(handle, o.base, apiTok), { headers })
  }

  oauthCfg() {
    const { VIBETIME_OAUTH_CLIENT_ID, VIBETIME_OAUTH_CLIENT_SECRET, VIBETIME_PUBLIC_URL,
      VIBETIME_OAUTH_BASE = 'https://auth.hackclub.com' } = this.env
    if (!VIBETIME_OAUTH_CLIENT_ID || !VIBETIME_PUBLIC_URL) return null
    return {
      clientId: VIBETIME_OAUTH_CLIENT_ID, clientSecret: VIBETIME_OAUTH_CLIENT_SECRET, base: VIBETIME_PUBLIC_URL,
      redirect: `${VIBETIME_PUBLIC_URL}/auth/callback`,
      authorize: `${VIBETIME_OAUTH_BASE}/oauth/authorize`, token: `${VIBETIME_OAUTH_BASE}/oauth/token`,
      userinfo: `${VIBETIME_OAUTH_BASE}/oauth/userinfo`,
    }
  }

  live(request, user) {
    if (request.headers.get('Upgrade') !== 'websocket') return fail(426, 'expected websocket')
    const pair = new WebSocketPair()
    const [client, server] = [pair[0], pair[1]]
    const existing = this.sockets.get(user.id)
    if (existing && existing.size >= MAX_SOCKETS_PER_USER) return fail(429, 'too many live viewers')
    server.accept()
    if (!this.sockets.has(user.id)) this.sockets.set(user.id, new Set())
    this.sockets.get(user.id).add(server)
    server.send(JSON.stringify(this.insights(user, 'UTC')))
    const drop = () => this.sockets.get(user.id)?.delete(server)
    server.addEventListener('close', drop)
    server.addEventListener('error', drop)
    return new Response(null, { status: 101, webSocket: client })
  }

  profilePage(user, owner) {
    return new Response(profileHTML(user.handle, owner ? { projects: this.ownProjects(user.id), blocked: this.blockedProjects(user.id), public: !!user.public,
      listed: !this.sql.exec('SELECT 1 FROM board_hidden WHERE user_id = ?', user.id).toArray().length } : null),
      { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store' } })
  }
}

// ---- helpers (pure) live in vibetime-core.js
const TOGGLE_CSS = `.theme-toggle{position:absolute;top:.4rem;right:.75rem;z-index:1;padding:6px;border:0;background:none;color:var(--fg);font:inherit;font-size:1rem;cursor:pointer}.theme-face{display:inline-flex;align-items:center;gap:.45rem;padding:.25rem .7rem .25rem .5rem;border:2px solid var(--fg);border-radius:.75rem;background:var(--bg);transition:transform .15s,background-color .15s,color .15s}.theme-toggle:hover .theme-face,.theme-toggle:focus-visible .theme-face{background:var(--fg);color:var(--bg);transform:translateY(-2px) rotate(-1deg)}.theme-icon{display:block;width:1.15rem;height:1.15rem;flex:0 0 auto;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}@media(prefers-reduced-motion:reduce){.theme-face{transition:none}.theme-toggle:hover .theme-face,.theme-toggle:focus-visible .theme-face{transform:none}}`
// shared by the signed-in page and its error page
const PAPER_CSS = `@font-face{font-family:"xkcd Script";src:url("/cdn/fonts/xkcd-script-latin.woff2") format("woff2");font-display:swap}
:root{color-scheme:light;--bg:#fffdf7;--fg:#222;--code-bg:#eee9dc;--code-fg:#594733;--link:#9c2a86}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]){color-scheme:dark;--bg:#1b1a17;--fg:#ece6d8;--code-bg:#2e2b25;--code-fg:#dcc6a6;--link:#f29fe6}}
:root[data-theme="dark"]{color-scheme:dark;--bg:#1b1a17;--fg:#ece6d8;--code-bg:#2e2b25;--code-fg:#dcc6a6;--link:#f29fe6}`

function authPage(body) {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>vibetime login</title><script src="/cdn/theme.js"></script><style>
${PAPER_CSS}
body{margin:0;background:var(--bg);color:var(--fg);font:1.25rem/1.5 "xkcd Script",cursive}
main{width:min(42rem,calc(100% - 3rem));margin:4.5rem auto 3rem}
h1{margin:0 0 .5rem;font-size:2rem;line-height:1.25;font-weight:normal;overflow-wrap:anywhere}
a{color:var(--link)}
.box{position:relative;margin:1.25rem 0;padding:.9rem 3.8rem .9rem 1rem;border-radius:.75rem;background:var(--code-bg);color:var(--code-fg)}
.box code{display:block;padding:0;background:none;color:inherit;font:.95rem/1.8 ui-monospace,Menlo,Consolas,monospace;overflow-wrap:anywhere}
.g{display:inline-block;max-width:100%}.f{white-space:nowrap}
p code{padding:.08em .35em;border-radius:.35em;background:var(--code-bg);color:var(--code-fg);font:inherit}
#copy{position:absolute;top:.6rem;right:.6rem;display:inline-flex;align-items:center;justify-content:center;width:2.5rem;height:2.5rem;padding:0;border:0;border-radius:.5rem;background:transparent;color:inherit;cursor:pointer}
#copy:hover{background:#8883}
#copy.done{background:#e374d6;color:#222}
.i-done,.done .i-copy{display:none}.done .i-done{display:block}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
p code{white-space:nowrap}
@media(max-width:480px){.box{display:flex;flex-direction:column;padding-right:1rem}.box code{font-size:.74rem}#copy{position:static;order:1;align-self:flex-end;margin:0 -.5rem -.6rem 0}}
${TOGGLE_CSS}</style>
<main>${body}</main>`
}
// copy and check are Slack's glyphs, from sdmp.izie.top/icons
function tokenPage(handle, base, tok) {
  return authPage(`<h1>Signed in as ${esc(handle)}</h1>
<p>No <code>vibetime</code> on this computer yet? Install it first, it asks for the line below.</p>
<p style="margin:0">macOS or Linux</p>
<div class="box"><code>curl -fsSL https://raw.githubusercontent.com/IzieStratt/vibetime/main/scripts/install.sh | sh</code></div>
<p style="margin:0">Windows (PowerShell)</p>
<div class="box"><code>irm https://raw.githubusercontent.com/IzieStratt/vibetime/main/scripts/install.ps1 | iex</code></div>
<p style="margin:0">or with Homebrew</p>
<div class="box"><code>brew install --cask IzieStratt/tap/vibetime &amp;&amp; vibetime init</code></div>
<p>Then paste this where <code>vibetime init</code> is waiting, or run it.</p>
<div class="box"><button type="button" id="copy" aria-label="Copy command" title="Copy"><svg class="i-copy" viewBox="0 0 20 20" width="18" height="18" fill="currentColor" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M16.25 3a.75.75 0 0 1 .75.75v8.5a.75.75 0 0 1-.75.75h-8.5a.75.75 0 0 1-.75-.75v-8.5A.75.75 0 0 1 7.75 3zm0 11.5a2.25 2.25 0 0 0 2.25-2.25v-8.5a2.25 2.25 0 0 0-2.25-2.25h-8.5A2.25 2.25 0 0 0 5.5 3.75v8.5a2.25 2.25 0 0 0 2.25 2.25zM1.5 7.75v8.5a2.25 2.25 0 0 0 2.25 2.25h8.5a2.25 2.25 0 0 0 2.25-2.25V16H13v.25a.75.75 0 0 1-.75.75h-8.5a.75.75 0 0 1-.75-.75v-8.5A.75.75 0 0 1 3.75 7H4V5.5h-.25A2.25 2.25 0 0 0 1.5 7.75" clip-rule="evenodd"/></svg><svg class="i-done" viewBox="0 0 20 20" width="18" height="18" fill="currentColor" aria-hidden="true"><path fill="currentColor" d="M16.177 3.766a.75.75 0 0 1 1.146.968l-9.72 11.5-.06.063a.75.75 0 0 1-1.13-.121L2.633 10.7a.75.75 0 0 1 1.234-.852l3.223 4.669z"/></svg></button><span id="status" class="sr" role="status"></span><code id="cmd"><span class="g"><span class="f">vibetime login</span></span> <span class="g"><span class="f">-server</span> ${esc(base)}</span> <span class="g"><span class="f">-token</span> ${esc(tok)}</span></code></div>
<p>For another computer, run the same command there. Keep it private: signing in again makes a new token and turns this one off.</p>
<a href="${esc(base)}/u/${esc(handle)}">Your public profile</a>
<script>
const b=document.getElementById("copy"),c=document.getElementById("cmd"),s=document.getElementById("status");let t;
b.onclick=async()=>{try{await navigator.clipboard.writeText(c.textContent);b.classList.add("done");s.textContent="Copied"}
catch{const r=document.createRange();r.selectNodeContents(c);getSelection().removeAllRanges();getSelection().addRange(r);s.textContent="Selected, now copy it"}
clearTimeout(t);t=setTimeout(()=>{b.classList.remove("done");s.textContent=""},2000)};
</script>`)
}
// a person is looking at this, so explain and offer a retry instead of sending JSON
function signInFailed(base, status, message, manage) {
  return new Response(authPage(`<h1>Not signed in</h1><p>${esc(message)}</p><a href="${esc(base)}/auth/login${manage ? '?manage=1' : ''}">Try again</a>`),
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
}
// Profile and leaderboard: same paper and xkcd font as sign-in, the orange accent for data, no boxed outlines.
const PAGE_CSS = `${PAPER_CSS}
:root{--accent:#c2410c;--soft:color-mix(in srgb,var(--fg) 62%,var(--bg))}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]){--accent:#e374d6}}:root[data-theme="dark"]{--accent:#e374d6}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:1.15rem/1.5 "xkcd Script",cursive}
main{width:min(42rem,calc(100% - 2.5rem));margin:4.5rem auto 3rem}
h1{margin:0;font-size:2rem;line-height:1.25;font-weight:normal;overflow-wrap:anywhere}
h2{margin:2.25rem 0 .5rem;font-size:1.3rem;font-weight:normal}
p{margin:.25rem 0}a{color:var(--link)}.soft{color:var(--soft)}
table{width:100%;border-collapse:collapse}td{padding:.3rem 0;overflow-wrap:anywhere}td:last-child{text-align:right;white-space:nowrap;padding-left:1rem;font-variant-numeric:tabular-nums}
svg{display:block;width:100%;height:auto}
.box{border:2px solid var(--fg);border-radius:255px 14px 225px 14px/14px 225px 14px 255px;padding:.9rem 1.15rem}
.box>:first-child{margin-top:0}.box>:last-child{margin-bottom:0}
${TOGGLE_CSS}`

const FMT_JS = `const fmt=s=>{const h=Math.floor(s/3600),m=Math.floor(s%3600/60);return h?h+"h "+m+"m":m+"m"};`

function page(title, css, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><script src="/cdn/theme.js"></script><style>${PAGE_CSS}${css}</style></head><body><main>${body}</main></body></html>`
}

function leaderboardHTML(rows) {
  const fmt = (s) => { const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60); return h ? `${h}h ${m}m` : `${m}m` }
  const max = rows[0]?.seconds || 1
  const list = rows.map((r, i) => `<tr><td class="n soft">${i + 1}</td><td><a href="u/${encodeURIComponent(r.handle)}">${esc(r.handle)}</a><i style="width:${Math.max(1, Math.round(r.seconds / max * 100))}%"></i></td><td>${fmt(r.seconds)}</td></tr>`).join('')
  return page('vibetime leaderboard',
    `td{vertical-align:top;padding:.45rem 0}td.n{width:2.5rem}td i{display:block;height:.4rem;border-radius:.2rem;background:var(--accent)}`,
    `<h1>Leaderboard</h1><p class="soft">Last 7 days. Imported history doesn't count.</p>
${rows.length ? `<div class="box" style="margin-top:1.5rem"><table>${list}</table></div>` : '<div class="box" style="margin-top:1.5rem"><p>Nobody has tracked any time this week yet.</p></div>'}`)
}

// The owner's own list, with a two-step delete that needs no script.
function ownHTML({ projects, blocked, public: isPublic, listed }) {
  const status = !isPublic ? "Your profile is private, so you aren't on the leaderboard."
    : listed ? 'Your name and last 7 days of time are on the leaderboard.' : "You're not on the leaderboard."
  const board = `<h2 id="board">Leaderboard</h2><div class="box"><p>${status}</p><form class="add" method="post" action="../leaderboard/visibility"><input type="hidden" name="show" value="${listed ? 0 : 1}"><button>${listed ? 'Take me off the leaderboard' : 'Show me on the leaderboard'}</button></form></div>`
  const fmt = (s) => { const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60); return h ? `${h}h ${m}m` : `${m}m` }
  const rows = projects.map((p) => `<li><span class="name">${esc(p.project)}</span><span class="time">${p.tracked || !p.imported ? fmt(p.tracked) : ''}${p.imported ? `${p.tracked ? ' + ' : ''}${fmt(p.imported)} imported` : ''}</span>
<details><summary><span class="ask">delete</span><span class="keep">keep it</span></summary><form method="post" action="../projects/delete"><input type="hidden" name="project" value="${esc(p.project)}">
<p>Delete <b>${esc(p.project)}</b>? Its time is erased for good, and the name goes on your blocked list so it doesn't come back.</p><button>Yes, delete it</button></form></details></li>`).join('')
  return `<h2 id="yours">Your projects, all time</h2><div class="box">${projects.length ? `<ul class="own">${rows}</ul>` : '<p class="soft">No projects yet.</p>'}</div>
<h2 id="blocked">Blocked names</h2><div class="box"><p class="soft">Hidden from your profile and the leaderboard, even if synced.</p>
<form class="add" method="post" action="../projects/block"><input name="project" required maxlength="200" placeholder="project name" aria-label="Project name to block" autocomplete="off" autocapitalize="off"><button>Block</button></form>
<ul class="own">${blocked.map((n) => `<li><span class="name">${esc(n)}</span><form method="post" action="../projects/unblock"><input type="hidden" name="project" value="${esc(n)}"><button class="plain">unblock</button></form></li>`).join('')}</ul></div>
${board}
<form method="post" action="../auth/logout" style="margin-top:1.5rem"><button class="plain">Sign out</button></form>`
}

function profileHTML(handle, own) {
  const h = JSON.stringify(handle).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
  return page(`${esc(handle)} on vibetime`, `
.tiles{display:grid;grid-template-columns:repeat(4,1fr);gap:.75rem;margin-top:1.75rem}.tiles .box{padding:.75rem .9rem}
.tiles b{display:block;font-size:1.8rem;line-height:1.3;font-weight:normal;white-space:nowrap}.tiles span{display:block;font-size:.9rem;color:var(--soft)}
@media(max-width:560px){.tiles{grid-template-columns:repeat(2,1fr)}}
.split{display:flex;height:.9rem;border-radius:.45rem;overflow:hidden;background:var(--code-bg)}.split i{display:block;height:100%}
.legend{display:flex;flex-wrap:wrap;gap:.25rem 1.25rem;margin-top:.5rem;font-size:.95rem}.legend s{display:inline-block;width:.7rem;height:.7rem;border-radius:.2rem;margin-right:.4rem;text-decoration:none}
:root{--m0:var(--accent);--m1:color-mix(in srgb,var(--accent) 55%,var(--fg));--m2:color-mix(in srgb,var(--accent) 40%,var(--bg))}
rect.c0{fill:var(--code-bg)}rect.c1{fill:color-mix(in srgb,var(--accent) 30%,var(--bg))}rect.c2{fill:color-mix(in srgb,var(--accent) 60%,var(--bg))}rect.c3{fill:var(--accent)}rect.c4{fill:color-mix(in srgb,var(--accent) 70%,var(--fg))}
.live{display:inline-block;width:.55rem;height:.55rem;border-radius:50%;background:var(--accent);margin-right:.45rem}
.own{list-style:none;margin:0;padding:0}.own li{position:relative;display:grid;grid-template-columns:minmax(0,1fr) auto 4.6rem;column-gap:1rem;align-items:baseline;padding:.3rem 0}
.own .name{overflow-wrap:anywhere}.own .time{text-align:right;font-variant-numeric:tabular-nums}.own details{grid-column:1/-1;grid-row:2}
.own summary{position:absolute;right:0;top:.3rem;list-style:none;cursor:pointer;color:var(--link);text-decoration:underline;text-align:right}.own summary::-webkit-details-marker{display:none}
.own .keep,.own [open] .ask{display:none}.own [open] .keep{display:inline}.own details form{margin:.5rem 0 .75rem;padding:.9rem 1rem;border-radius:.75rem;background:var(--code-bg);color:var(--code-fg)}
.own details p{margin:0 0 .75rem;overflow-wrap:anywhere}.own button,.add button{border:2px solid var(--fg);border-radius:.6rem;padding:.45rem .9rem;background:var(--accent);color:var(--bg);font:inherit;cursor:pointer}
.own li>form{grid-column:3;text-align:right}.add{display:flex;gap:.6rem;margin:.75rem 0}.add input{flex:1;min-width:0;border:2px solid var(--fg);border-radius:.6rem;padding:.5rem .8rem;background:var(--code-bg);color:var(--fg);font:inherit}
button.plain{padding:0;border:0;background:none;color:var(--link);font:inherit;text-decoration:underline;cursor:pointer}`,
    `<h1 id="h">${esc(handle)}</h1><p class="soft"><span class="live"></span>Live. <a href="../leaderboard">Leaderboard</a></p>
<div class="tiles"><div class="box"><b id="today">–</b><span>today</span></div><div class="box"><b id="week">–</b><span id="weekd">last 7 days</span></div>
<div class="box"><b id="streak">–</b><span id="streakd">day streak</span></div><div class="box"><b id="best">–</b><span id="bestd">best day</span></div></div>
<h2>Last 6 months</h2><div class="box"><svg id="heat" role="img" aria-label="Attended time per day, last 6 months"></svg>
<p class="soft" style="font-size:.9rem" id="picked"></p></div>
<h2>Where your attention went</h2><div class="box"><div class="split" id="split"></div><div class="legend" id="splitl"></div></div>
${own ? ownHTML(own) : `<h2>Projects, last 30 days</h2><div class="box"><table id="projects"></table></div>
<div id="imp" hidden><h2>Imported history (unverified)</h2><div class="box"><table id="imported"></table></div></div>
<p class="soft" style="margin-top:2rem;font-size:.95rem">Is this you? <a href="../auth/login?manage=1" rel="nofollow">Sign in to delete or block projects</a></p>`}
<script>
const handle=${h},tz=Intl.DateTimeFormat().resolvedOptions().timeZone||"UTC",NS="http://www.w3.org/2000/svg";
${FMT_JS}
const set=(id,v)=>document.getElementById(id).textContent=v;
function heat(days){const svg=document.getElementById("heat");svg.replaceChildren();const off=new Date(days[0].date+"T12:00:00Z").getUTCDay();
 svg.setAttribute("viewBox","0 0 "+(Math.ceil((days.length+off)/7)*12-2)+" 82");
 days.forEach((d,i)=>{const n=i+off,r=document.createElementNS(NS,"rect"),s=d.seconds,label=d.date+": "+fmt(s);
 r.setAttribute("x",Math.floor(n/7)*12);r.setAttribute("y",n%7*12);r.setAttribute("width",10);r.setAttribute("height",10);r.setAttribute("rx",2);
 r.setAttribute("class","c"+(s<60?0:s<900?1:s<3600?2:s<10800?3:4));r.onclick=()=>set("picked",label);
 const t=document.createElementNS(NS,"title");t.textContent=label;r.append(t);svg.append(r)})}
function rows(id,obj){const t=document.getElementById(id);t.replaceChildren();const list=Object.entries(obj).sort((a,b)=>b[1]-a[1]);
 list.forEach(([p,sec])=>{const r=t.insertRow();r.insertCell().textContent=p;r.insertCell().textContent=fmt(sec)});return list.length}
function render(s){const today=s.days[s.days.length-1];
 set("today",fmt(today.seconds));set("week",fmt(s.week_seconds));const diff=s.week_seconds-s.prev_week_seconds;
 set("weekd",s.prev_week_seconds?(diff>=0?"up ":"down ")+fmt(Math.abs(diff))+" on last week":"last 7 days");
 set("streak",s.current_streak);set("streakd","day streak, best "+s.longest_streak);
 set("best",fmt(s.best_day.seconds));set("bestd",s.best_day.seconds?"best day, "+s.best_day.date:"best day");
 heat(s.heat);
 const modes=[["hands-on",s.hands_on_seconds,"--m0"],["steering the AI",s.steering_seconds,"--m1"],["watching the agent",s.watching_seconds,"--m2"]];
 const mt=modes.reduce((a,m)=>a+m[1],0),sp=document.getElementById("split"),sl=document.getElementById("splitl");sp.replaceChildren();sl.replaceChildren();
 modes.forEach(([name,sec,v])=>{const pct=mt?Math.round(sec/mt*100):0,seg=document.createElement("i");seg.style.width=pct+"%";seg.style.background="var("+v+")";seg.title=name+": "+fmt(sec);sp.append(seg);
 const l=document.createElement("span"),sw=document.createElement("s");sw.style.background="var("+v+")";l.append(sw,pct+"% "+name);sl.append(l)});
 if(document.getElementById("projects")){rows("projects",s.projects);document.getElementById("imp").hidden=!rows("imported",s.imported||{})}}
async function poll(){try{const r=await fetch("/vibetime/app/api/v1/users/"+encodeURIComponent(handle)+"/insights?tz="+encodeURIComponent(tz));if(r.ok)render(await r.json())}catch{}}
poll();
// the socket only says "something changed": its payload is in UTC, so refetch in the viewer's time zone
let slow;const fallback=()=>slow||(slow=setInterval(poll,15000));
try{const ws=new WebSocket((location.protocol==="https:"?"wss":"ws")+"://"+location.host+"/vibetime/app/api/v1/users/"+encodeURIComponent(handle)+"/live");let first=true;ws.onmessage=()=>{if(first){first=false;return}poll()};ws.onclose=fallback}catch{fallback()}
</script>`)
}
