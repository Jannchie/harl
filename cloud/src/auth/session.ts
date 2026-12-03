// 一次请求的上下文，和"这个请求是谁"：浏览器的会话 Cookie、命令行的机器令牌。两种凭据不混用（见 docs/cloud.md）。

import type { Db, TokenIdentity } from '../db.ts'
import { bearer, fail, readCookie, randomToken, sha256 } from '../http.ts'

export interface Ctx {
  req: Request
  url: URL
  db: Db
  now: number
  /** 本站的来源（`https://harl.jannchie.com`）：WebAuthn 的 origin、写请求的来源校验都按它 */
  origin: string
  /** 限流认的来源（http.ts 的 sourceOf），不是原样的地址 */
  ip: string
  /** 公开读接口的限流（Cloudflare 的 rate limiting 绑定）；本地开发和测试里没有 */
  readLimit?: { limit: (o: { key: string }) => Promise<{ success: boolean }> }
  /** GitHub OAuth App 的凭据和往外发请求用的 fetch（测试里换成假的）；没配就没有 GitHub 登录 */
  github?: { clientId: string, clientSecret: string, fetch: typeof fetch }
}

const SESSION_MS = 30 * 86_400_000

/** https 下用 `__Host-` 前缀：别的子域名种不了、也盖不掉这个 Cookie。本地开发是 http，带不了这个前缀 */
export function cookieName(c: Ctx, base = 'harl') {
  return c.origin.startsWith('https:') ? `__Host-${base}` : base
}

/** 种（或清掉，maxAgeSec = 0）一个 HttpOnly、SameSite=Lax 的 Cookie */
export function setCookie(c: Ctx, value: string, maxAgeSec: number, base = 'harl') {
  const secure = c.origin.startsWith('https:') ? '; Secure' : ''
  return `${cookieName(c, base)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`
}

/** 开一个会话，返回要带上的 set-cookie；账号已经不在了（登录和删号撞上）返回 null */
export async function startSession(c: Ctx, userId: number): Promise<Record<string, string> | null> {
  const token = randomToken()
  const ok = await c.db.putSession(await sha256(token), userId, c.now + SESSION_MS)
  return ok ? { 'set-cookie': setCookie(c, token, SESSION_MS / 1000) } : null
}

export async function endSession(c: Ctx): Promise<Record<string, string>> {
  const token = readCookie(c.req, cookieName(c))
  if (token) await c.db.deleteSession(await sha256(token))
  return { 'set-cookie': setCookie(c, '', 0) }
}

/**
 * 会话 Cookie 对应的账号。写请求必须带着本站的 Origin：`*.jannchie.com` 的别的站点在浏览器看来是同站，
 * SameSite 挡不住它们；不带 Origin 的写请求（脚本、命令行）不认 Cookie。Origin 不是本站的请求在 app.ts 就拒了
 */
export async function session(c: Ctx): Promise<{ userId: number, hash: string } | null> {
  const write = c.req.method !== 'GET' && c.req.method !== 'HEAD'
  if (write && c.req.headers.get('origin') !== c.origin) return null
  const token = readCookie(c.req, cookieName(c))
  if (!token) return null
  const hash = await sha256(token)
  const userId = await c.db.sessionUser(hash, c.now)
  return userId == null ? null : { userId, hash }
}

export async function sessionUser(c: Ctx): Promise<number | null> {
  return (await session(c))?.userId ?? null
}

/** 机器令牌对应的账号和机器 */
export async function tokenIdentity(c: Ctx): Promise<(TokenIdentity & { hash: string }) | null> {
  const token = bearer(c.req)
  if (!token) return null
  const hash = await sha256(token)
  const id = await c.db.tokenIdentity(hash)
  if (!id) return null
  await c.db.touchToken(hash, c.now)
  return { ...id, hash }
}

/** 限流：这个 key 这一分钟超过 max 次就返回 429，否则 null */
export async function limited(c: Ctx, key: string, max: number): Promise<Response | null> {
  return (await c.db.hit(key, c.now)) > max ? fail('slow_down', 429) : null
}

/** 路由匹配的小工具 */
export function at(c: Ctx, method: string, path: string) {
  return c.req.method === method && c.url.pathname === path
}
