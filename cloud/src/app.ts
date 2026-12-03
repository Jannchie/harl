// 请求进来的唯一入口：`/v1/*` 是接口，其余是页面（静态资源，过一遍这里只为加响应头）。测试直接调这里，不经过 wrangler。

import { accountRoutes } from './auth/account.ts'
import { deviceRoutes } from './auth/device.ts'
import { githubRoutes } from './auth/github.ts'
import type { Ctx } from './auth/session.ts'
import type { D1 } from './db.ts'
import { Db } from './db.ts'
import { fail, sourceOf } from './http.ts'
import { ingestRoutes } from './ingest.ts'
import { readRoutes } from './read/routes.ts'

export interface Env {
  DB: D1
  /** 页面的静态资源；没绑（测试）时非接口路径回 404 */
  ASSETS?: { fetch: (req: Request) => Promise<Response> }
  /** 本站的来源。生产环境固定写在配置里，不跟着请求的 Host 走；不设（本地开发、测试）就用请求自己的 */
  ORIGIN?: string
  /** 公开读接口（汇总、徽章、卡片）的限流；没绑就不限 */
  READS?: Ctx['readLimit']
  /** GitHub OAuth App：client id 写在配置里，secret 用 `wrangler secret put`。两样都有才开 GitHub 登录 */
  GITHUB_CLIENT_ID?: string
  GITHUB_CLIENT_SECRET?: string
  /** 往 GitHub 发请求用的 fetch；测试里换成假的，生产环境不设 */
  OUTBOUND?: typeof fetch
}

/** 页面的响应头：不许被别的站嵌进 iframe（授权确认页防点击劫持）；授权码在网址里，不随 Referer 带出去 */
const PAGE_HEADERS = {
  'content-security-policy': "frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
}

async function page(req: Request, env: Env): Promise<Response> {
  if (!env.ASSETS) return fail('not_found', 404)
  const res = await env.ASSETS.fetch(req)
  const headers = new Headers(res.headers)
  for (const [k, v] of Object.entries(PAGE_HEADERS)) headers.set(k, v)
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

/** 接口之外还有两类地址归 Worker 自己答：徽章和卡片 */
const API = /^\/(v1|badge|card)\//

export async function handle(req: Request, env: Env, now = Date.now()): Promise<Response> {
  const url = new URL(req.url)
  if (!API.test(url.pathname)) return page(req, env)

  const origin = env.ORIGIN ?? url.origin
  // 浏览器发来的跨站写请求一律拒掉（不带 Origin 的是命令行，它不认 Cookie，见 sessionUser）
  const from = req.headers.get('origin')
  if (req.method !== 'GET' && req.method !== 'HEAD' && from && from !== origin) return fail('bad_origin', 403)

  const github = env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET
    ? { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET, fetch: env.OUTBOUND ?? ((i: RequestInfo | URL, o?: RequestInit) => fetch(i, o)) }
    : undefined
  const c: Ctx = { req, url, db: new Db(env.DB), now, origin, ip: sourceOf(req.headers.get('cf-connecting-ip')), readLimit: env.READS, github }
  try {
    return (await readRoutes(c)) ?? (await githubRoutes(c)) ?? (await accountRoutes(c)) ?? (await deviceRoutes(c)) ?? (await ingestRoutes(c)) ?? fail('not_found', 404)
  }
  catch (e) {
    console.error(e)
    return fail('internal', 500)
  }
}

/** 定时任务：清掉过期的挑战、会话、设备码和限流计数 */
export async function sweep(env: Env, now = Date.now()) {
  await new Db(env.DB).sweep(now)
}
