// MCP 的授权：本站自己当 OAuth 2.1 的授权服务器，`/mcp` 是受它保护的资源。
//
// MCP 客户端（Claude、Cursor、VS Code……）照 MCP 的授权规范走：`/mcp` 回 401 → 读受保护资源的元数据（RFC 9728）
// → 读授权服务器的元数据（RFC 8414）→ 动态注册自己（RFC 7591）→ 带 PKCE 打开 `/authorize`（这是页面，见
// web/src/pages/AuthorizePage.vue）→ 用户在浏览器里登录、确认 → 授权码换令牌。用户要做的只有在确认页上点"允许"。
//
// 几条约束：
// - 客户端都是公开客户端，没有 secret。谁都能注册一个自称 "Claude" 的客户端，所以确认页上的名字标明是自报的，
//   真正说明令牌会给谁的是回调地址的主机，确认页把它显示出来
// - 授权码只能用 S256 的 PKCE 换，换一次就作废，几分钟过期
// - 访问令牌一小时；刷新令牌每用一次就换一个新的，用过的再被拿来用说明泄露了，整个授权一起吊销（OAuth 2.1 §4.3.1）
// - 令牌的权限比会话 Cookie 小：只有 `read` / `write` 两个范围，加删通行密钥、解绑 GitHub、删号这些
//   要当场确认身份的操作（proof.ts）令牌做不了
// - 这些端点只认请求里的参数和令牌，不认 Cookie，所以允许跨站调用（app.ts 给它们加 CORS）；
//   要 Cookie 的只有确认页背后的 `/v1/oauth/*`，它们照常要本站的 Origin

import { base64url, body, fail, json, randomToken, sha256 } from '../http.ts'
import type { Ctx } from './session.ts'
import { at, limited, session } from './session.ts'

/** read：看账号、机器、项目和汇总；write：改可见性、只读 key、机器名，删机器，吊销授权 */
export const SCOPES = ['read', 'write'] as const
export type Scope = (typeof SCOPES)[number]

const CODE_MS = 5 * 60_000
const ACCESS_MS = 60 * 60_000
const REFRESH_MS = 30 * 86_400_000

/** `/mcp` 的地址：受保护资源的标识（RFC 8707 的 resource） */
export const resourceOf = (c: Ctx) => `${c.origin}/mcp`
export const resourceMetadataOf = (c: Ctx) => `${c.origin}/.well-known/oauth-protected-resource/mcp`

/** 空格分隔的范围 → 认识的那几个，按固定顺序。不认识的丢掉；一个都没剩（包括没写）就是全部 */
export function parseScope(v: unknown): Scope[] {
  const asked = new Set(String(v ?? '').split(/\s+/))
  const known = SCOPES.filter(s => asked.has(s))
  return known.length ? known : [...SCOPES]
}

// ---------- 回调地址 ----------

/** 这些协议的地址拿来跳转就是在本站执行脚本或读本地文件 */
const BANNED_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:', 'filesystem:'])
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * 注册时交上来的回调地址合不合格：https；http 只许本机回环（桌面客户端起一个本地端口收授权码，RFC 8252 §7.3）；
 * 私有协议（`cursor://…`）也行（RFC 8252 §7.1）。不许带 fragment
 */
function validRedirect(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 2000) return null
  let u: URL
  try {
    u = new URL(raw)
  }
  catch {
    return null
  }
  if (u.hash || BANNED_SCHEMES.has(u.protocol)) return null
  if (u.protocol === 'http:' && !LOOPBACK.has(u.hostname)) return null
  return raw
}

/** 授权请求里的回调地址对不对得上注册的：逐字相同；本机回环的端口每次可以不一样（RFC 8252 §7.3） */
function redirectMatches(registered: string, given: string): boolean {
  if (registered === given) return true
  try {
    const [a, b] = [new URL(registered), new URL(given)]
    return a.protocol === 'http:' && LOOPBACK.has(a.hostname) && b.protocol === 'http:' && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search
  }
  catch {
    return false
  }
}

/** 确认页上显示的"令牌会交给谁"：回调地址的主机；私有协议显示协议本身 */
export function redirectHost(uri: string): string {
  try {
    const u = new URL(uri)
    return u.host || u.protocol.replace(/:$/, '')
  }
  catch {
    return uri
  }
}

// ---------- 授权请求 ----------

export interface AuthorizeRequest {
  client: { id: string, name: string, uri: string }
  redirect_uri: string
  scope: Scope[]
  challenge: string
  state: string | null
}

/** 把错误交回给客户端的跳转地址（RFC 6749 §4.1.2.1），带上 iss（RFC 9207） */
function errorRedirect(c: Ctx, redirectUri: string, error: string, state: string | null) {
  const u = new URL(redirectUri)
  u.searchParams.set('error', error)
  if (state !== null) u.searchParams.set('state', state)
  u.searchParams.set('iss', c.origin)
  return u.toString()
}

/**
 * 检查一个授权请求（确认页把地址上的参数原样交过来）。
 * 客户端、回调地址不对的不能跳回去（跳去哪都不可信），回 `{ error }`，确认页上显示；
 * 别的错误照规范跳回客户端，回 `{ error, redirect }`
 */
async function checkAuthorize(c: Ctx, q: Record<string, unknown>): Promise<AuthorizeRequest | { error: string, redirect?: string }> {
  const client = await c.db.client(String(q.client_id ?? ''))
  if (!client) return { error: 'unknown_client' }
  const given = q.redirect_uri === undefined || q.redirect_uri === '' ? null : String(q.redirect_uri)
  // 没写回调地址：只注册了一个时就是它
  const redirectUri = given === null
    ? (client.redirect_uris.length === 1 ? client.redirect_uris[0]! : null)
    : (client.redirect_uris.some(r => redirectMatches(r, given)) ? given : null)
  if (!redirectUri) return { error: 'bad_redirect' }

  const state = q.state === undefined || q.state === null ? null : String(q.state)
  const back = (error: string) => ({ error, redirect: errorRedirect(c, redirectUri, error, state) })
  if (q.response_type !== 'code') return back('unsupported_response_type')
  const challenge = String(q.code_challenge ?? '')
  if (q.code_challenge_method !== 'S256' || !/^[\w-]{43,128}$/.test(challenge)) return back('invalid_request')
  // resource 可写可不写；写了就得是 `/mcp`（或者本站本身）
  if (q.resource !== undefined && q.resource !== '') {
    const r = String(q.resource).replace(/\/$/, '')
    if (r !== resourceOf(c) && r !== c.origin) return back('invalid_target')
  }
  return { client: { id: client.id, name: client.name, uri: client.uri }, redirect_uri: redirectUri, scope: parseScope(q.scope), challenge, state }
}

// ---------- 令牌 ----------

async function issue(c: Ctx, grant: { user_id: number, client_id: string, scope: string } | { grant_id: number }, scope: string) {
  const access = `harl_at_${randomToken()}`
  const refresh = `harl_rt_${randomToken()}`
  const tokens = [
    { hash: await sha256(access), kind: 'access' as const, expires_at: c.now + ACCESS_MS },
    { hash: await sha256(refresh), kind: 'refresh' as const, expires_at: c.now + REFRESH_MS },
  ]
  const ok = 'grant_id' in grant ? await c.db.addTokens(grant.grant_id, tokens) : (await c.db.grantTokens(grant, tokens, c.now)) !== null
  if (!ok) return fail('invalid_grant')
  return json({ access_token: access, token_type: 'Bearer', expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope }, 200, { pragma: 'no-cache' })
}

/** 令牌端点的参数：规范要求表单编码，有的客户端发 JSON，两样都收 */
async function params(req: Request): Promise<Record<string, string>> {
  const type = req.headers.get('content-type') ?? ''
  if (type.includes('application/json')) return Object.fromEntries(Object.entries(await body(req)).map(([k, v]) => [k, String(v ?? '')]))
  return Object.fromEntries(new URLSearchParams(await req.text().catch(() => '')))
}

/** 公开客户端只报 client_id；有的客户端照 client_secret_basic 的样子把它放在 Basic 头里，也认 */
function clientIdOf(req: Request, p: Record<string, string>): string {
  const m = /^Basic\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')
  if (m) {
    try {
      return decodeURIComponent(atob(m[1]!).split(':')[0] ?? '')
    }
    catch {
      return ''
    }
  }
  return p.client_id ?? ''
}

async function token(c: Ctx): Promise<Response> {
  const slow = await limited(c, `oauth-token:${c.ip}`, 60)
  if (slow) return slow
  const p = await params(c.req)
  const clientId = clientIdOf(c.req, p)

  if (p.grant_type === 'authorization_code') {
    const code = await c.db.takeCode(await sha256(p.code ?? ''), c.now)
    if (!code || code.client_id !== clientId) return fail('invalid_grant')
    if (p.redirect_uri && p.redirect_uri !== code.redirect_uri) return fail('invalid_grant')
    const verifier = p.code_verifier ?? ''
    if (!/^[\w.~-]{43,128}$/.test(verifier)) return fail('invalid_grant')
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
    if (base64url(digest) !== code.challenge) return fail('invalid_grant')
    return issue(c, { user_id: code.user_id, client_id: code.client_id, scope: code.scope }, code.scope)
  }

  if (p.grant_type === 'refresh_token') {
    const hash = await sha256(p.refresh_token ?? '')
    const t = await c.db.oauthToken(hash)
    if (!t || t.kind !== 'refresh' || t.expires_at <= c.now || t.client_id !== clientId) return fail('invalid_grant')
    if (t.used) {
      // 用过的刷新令牌又来了：它或者它换出来的那个已经落到别人手里，整个授权作废，让用户重新授权
      await c.db.revokeOAuthGrant(t.grant_id)
      return fail('invalid_grant')
    }
    // 同一个刷新令牌被两个请求同时拿来换：只有一个换得到（另一个多半是客户端自己并发了，不当泄露处理）
    if (!(await c.db.useRefresh(hash))) return fail('invalid_grant')
    // 刷新时可以要更小的范围，不能要更大的
    const held = t.scope.split(' ')
    const scope = p.scope ? parseScope(p.scope).filter(s => held.includes(s)).join(' ') || t.scope : t.scope
    return issue(c, { grant_id: t.grant_id }, scope)
  }

  return fail('unsupported_grant_type')
}

// ---------- 路由 ----------

export async function oauthRoutes(c: Ctx): Promise<Response | null> {
  const p = c.url.pathname

  // ---------- 元数据 ----------
  if (c.req.method === 'GET' && (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp')) {
    return json({
      resource: resourceOf(c),
      authorization_servers: [c.origin],
      scopes_supported: SCOPES,
      bearer_methods_supported: ['header'],
      resource_name: 'harl cloud',
      resource_documentation: 'https://github.com/Jannchie/harl/blob/master/docs/cloud.md#mcp',
    }, 200, { 'cache-control': 'public, max-age=3600' })
  }
  if (c.req.method === 'GET' && p === '/.well-known/oauth-authorization-server') {
    return json({
      issuer: c.origin,
      authorization_endpoint: `${c.origin}/authorize`,
      token_endpoint: `${c.origin}/oauth/token`,
      registration_endpoint: `${c.origin}/oauth/register`,
      revocation_endpoint: `${c.origin}/oauth/revoke`,
      scopes_supported: SCOPES,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
    }, 200, { 'cache-control': 'public, max-age=3600' })
  }

  // ---------- 动态注册（RFC 7591）：只发公开客户端 ----------
  if (at(c, 'POST', '/oauth/register')) {
    const slow = await limited(c, `oauth-register:${c.ip}`, 20)
    if (slow) return slow
    const b = await body(c.req)
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(validRedirect) : []
    if (!uris.length || uris.length > 10 || uris.some(u => u === null)) return fail('invalid_redirect_uri')
    const grants = Array.isArray(b.grant_types) ? b.grant_types : ['authorization_code']
    if (grants.some(g => g !== 'authorization_code' && g !== 'refresh_token')) return fail('invalid_client_metadata')
    const name = String(b.client_name ?? '').trim().slice(0, 60) || redirectHost(uris[0]!)
    const uri = typeof b.client_uri === 'string' && /^https:\/\//.test(b.client_uri) ? b.client_uri.slice(0, 200) : ''
    const id = `harl_client_${randomToken(18)}`
    await c.db.putClient({ id, name, uri, redirect_uris: uris as string[] }, c.now)
    return json({
      client_id: id,
      client_id_issued_at: Math.floor(c.now / 1000),
      client_name: name,
      ...(uri ? { client_uri: uri } : {}),
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SCOPES.join(' '),
    }, 201)
  }

  if (at(c, 'POST', '/oauth/token')) return token(c)

  // ---------- 吊销（RFC 7009）：不管令牌在不在都回成功；刷新令牌连同整个授权一起吊销 ----------
  if (at(c, 'POST', '/oauth/revoke')) {
    const q = await params(c.req)
    const hash = await sha256(q.token ?? '')
    const t = await c.db.oauthToken(hash)
    if (t && t.client_id === clientIdOf(c.req, q)) {
      if (t.kind === 'refresh') await c.db.revokeOAuthGrant(t.grant_id)
      else await c.db.deleteOAuthToken(hash)
    }
    return new Response(null, { status: 200 })
  }

  // ---------- 确认页背后的两个接口：要登录 ----------
  const request = at(c, 'POST', '/v1/oauth/request')
  const approve = at(c, 'POST', '/v1/oauth/approve')
  if (request || approve) {
    const s = await session(c)
    if (!s) return fail('unauthorized', 401)
    const b = await body(c.req)
    const r = await checkAuthorize(c, (b.params && typeof b.params === 'object' ? b.params : {}) as Record<string, unknown>)
    if ('error' in r) return json(r, r.redirect ? 200 : 400)
    if (request) {
      return json({
        client: { name: r.client.name, uri: r.client.uri },
        redirect_host: redirectHost(r.redirect_uri),
        scope: r.scope,
        known: !!(await c.db.hasOAuthGrant(s.userId, r.client.id)),
      })
    }
    if (b.approve !== true) return json({ redirect: errorRedirect(c, r.redirect_uri, 'access_denied', r.state) })
    // 用户可以只给一部分范围（只读）
    const scope = (Array.isArray(b.scope) ? r.scope.filter(x => (b.scope as unknown[]).includes(x)) : r.scope)
    if (!scope.length) return fail('bad_scope')
    const code = randomToken()
    const ok = await c.db.putCode({ hash: await sha256(code), user_id: s.userId, client_id: r.client.id, redirect_uri: r.redirect_uri, challenge: r.challenge, scope: scope.join(' '), expires_at: c.now + CODE_MS })
    if (!ok) return fail('unauthorized', 401)
    const u = new URL(r.redirect_uri)
    u.searchParams.set('code', code)
    if (r.state !== null) u.searchParams.set('state', r.state)
    u.searchParams.set('iss', c.origin)
    return json({ redirect: u.toString() })
  }

  // ---------- 设置页：授权过的应用 ----------
  if (at(c, 'GET', '/v1/me/apps')) {
    const s = await session(c)
    if (!s) return fail('unauthorized', 401)
    return json({ apps: await appsOf(c, s.userId) })
  }
  const app = /^\/v1\/me\/apps\/(\d+)$/.exec(p)
  if (app && c.req.method === 'DELETE') {
    const s = await session(c)
    if (!s) return fail('unauthorized', 401)
    if (!(await c.db.revokeOAuthGrant(Number(app[1]), s.userId))) return fail('not_found', 404)
    return json({ apps: await appsOf(c, s.userId) })
  }
  return null
}

/** 授权过的应用，设置页和 MCP 的工具共用 */
export async function appsOf(c: Ctx, userId: number) {
  return (await c.db.grantsOf(userId)).map(g => ({
    id: g.id,
    name: g.name,
    uri: g.uri,
    redirect_host: redirectHost((JSON.parse(g.redirect_uris) as string[])[0] ?? ''),
    scope: g.scope.split(' '),
    created_at: g.created_at,
    last_used: g.last_used,
  }))
}
