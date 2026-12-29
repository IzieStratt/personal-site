// Read-only MCP server for blog drafts, for agents: POST https://blog.izie.top/mcp with a bearer token.
// Two tools, list_drafts and read_draft. Nothing here writes, publishes or deletes.
// Only the SHA-256 of the token is here (the token is 256 random bits, so the hash is safe to publish).
// To rotate: set the BLOG_MCP_TOKEN_SHA256 var, or change the constant. No token matches = 401.
import { listDrafts, getDraft } from './blog-drafts.js'
import { parsePost } from '../../blog/post-format.js'

const TOKEN_SHA256 = '8943cdef67dea976885e8140b25beb58a06d1be7054ababdb7c8788e189dd3de'
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']
const TOOLS = [
  { name: 'list_drafts', description: 'List unpublished blog drafts: slug, title, last update, length in characters.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'read_draft', description: 'Read one unpublished draft by slug, as its markdown source.', inputSchema: { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'] }, annotations: { readOnlyHint: true } },
]
const HEADERS = { 'content-type': 'application/json', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'x-robots-tag': 'noindex' }
const reply = (body, status = 200, extra = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { ...HEADERS, ...extra } })
const rpcError = (id, code, message, status = 200) => reply({ jsonrpc: '2.0', id, error: { code, message } }, status)

async function authorized(request, env) {
  const token = /^Bearer (\S+)$/i.exec(request.headers.get('authorization') || '')?.[1]
  if (!token) return false
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('') === (env.BLOG_MCP_TOKEN_SHA256 || TOKEN_SHA256)
}

async function callTool(env, name, args) {
  if (name === 'list_drafts') {
    return (await listDrafts(env)).map((d) => ({ slug: d.slug, title: parsePost(d.slug, d.text).title, updated: d.updated, characters: d.text.length }))
  }
  const draft = typeof args?.slug === 'string' ? await getDraft(env, args.slug) : null
  if (!draft) throw new Error('no draft with that slug')
  return { slug: draft.slug, updated: draft.updated, markdown: draft.text }
}

export async function handleBlogMcp(request, env) {
  if (!await authorized(request, env)) return reply({ error: 'unauthorized' }, 401, { 'www-authenticate': 'Bearer' })
  if (request.method !== 'POST') return reply({ error: 'POST only' }, 405, { allow: 'POST' })
  let msg
  try { msg = await request.json() } catch { return rpcError(null, -32700, 'parse error', 400) }
  if (!msg || Array.isArray(msg) || typeof msg.method !== 'string') return rpcError(null, -32600, 'invalid request', 400)
  const { id, method, params } = msg
  if (id === undefined) return reply(null, 202) // notification
  const ok = (result) => reply({ jsonrpc: '2.0', id, result })
  if (method === 'initialize') {
    return ok({ protocolVersion: PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: { name: 'izie-blog-drafts', version: '1.0.0' } })
  }
  if (method === 'ping') return ok({})
  if (method === 'tools/list') return ok({ tools: TOOLS })
  if (method === 'tools/call') {
    if (!TOOLS.some((t) => t.name === params?.name)) return rpcError(id, -32602, 'unknown tool')
    try {
      return ok({ content: [{ type: 'text', text: JSON.stringify(await callTool(env, params.name, params.arguments), null, 2) }] })
    } catch (e) {
      return ok({ content: [{ type: 'text', text: e.message === 'no draft with that slug' ? e.message : 'could not read drafts' }], isError: true })
    }
  }
  return rpcError(id, -32601, 'method not found')
}
