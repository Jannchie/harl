// 读的接口：一个账号的汇总（主页和报表用）、徽章、卡片。除了本人看自己，都是不用登录的公开地址——
// 能看到什么由 visibility.ts 定，这里只负责认出访问者是谁、把范围和样式的参数读对。
//
// 徽章和卡片不看 Cookie：它们是嵌在别处的图，本人在制作页里预览到的必须和别人看到的一样。

import type { Ctx } from '../auth/session.ts'
import { sessionUser } from '../auth/session.ts'
import type { User } from '../db.ts'
import { fail, json } from '../http.ts'
import type { Metric } from './badge.ts'
import { badge, METRIC_FACET, METRICS } from './badge.ts'
import type { CardKind, Lang, Theme } from './card.ts'
import { card, CARD_FACET, CARD_RANGE, CARDS, LANGS, THEMES } from './card.ts'
import { parseRange, tzSeconds } from './range.ts'
import type { Summary } from './summary.ts'
import { summarize } from './summary.ts'
import type { Facet, Viewer } from './visibility.ts'
import { keyMatches, parseVisibility, visibleFacets } from './visibility.ts'

/** 画徽章的服务。徽章的 .svg 地址只是跳到它那里 */
const SHIELDS = 'https://shields.jannchie.com'
/** 公开的应答在边缘和浏览器里留多久：可见性改了、key 换了，最多这么久之后生效 */
const PUBLIC_TTL = 300

const USERNAME = /^[a-z0-9_]{3,20}$/

function pick<T extends string>(v: string | null, allowed: readonly T[], fallback: T): T {
  return (allowed as readonly string[]).includes(v ?? '') ? (v as T) : fallback
}

/**
 * 公开地址的两道闸：先看边缘缓存里有没有同一个地址的应答，没有再过限流（每个地址每分钟若干次），都过了才去查库。
 * 一次汇总要扫这个账号在范围里的全部行，不拦着的话换着参数刷就能把数据库的读配额耗光。
 * 本地开发和测试里没有这两样东西，直接放行
 */
async function guarded(c: Ctx, make: () => Promise<Response>): Promise<Response> {
  const cache = (globalThis as { caches?: { default?: { match: (r: Request) => Promise<Response | undefined>, put: (r: Request, s: Response) => Promise<void> } } }).caches?.default
  const hit = await cache?.match(c.req)
  if (hit) return hit
  if (c.readLimit && !(await c.readLimit.limit({ key: c.ip })).success) return fail('slow_down', 429)
  const res = await make()
  if (cache && res.status === 200) await cache.put(c.req, res.clone())
  return res
}

/** 按访问者裁剪过的汇总；`only` 是这次要用的面（徽章和卡片各只要一个）。没有这个用户、范围写错了都是 null */
async function publicSummary(c: Ctx, user: User | null, viewer: Viewer, rangeKey: string, only?: Facet): Promise<Summary | null> {
  if (!user) return null
  const range = parseRange(rangeKey, tzSeconds(c.url.searchParams.get('tz')), c.now)
  if (!range) return null
  const visible = visibleFacets(parseVisibility(user.visibility), viewer)
  return summarize(c.db, user.id, range, only ? visible.filter(f => f === only) : visible, c.now)
}

const publicCache = { 'cache-control': `public, max-age=${PUBLIC_TTL}` }

export async function readRoutes(c: Ctx): Promise<Response | null> {
  if (c.req.method !== 'GET') return null
  const q = c.url.searchParams

  // ---------- 汇总：本人看到全部，别人看到对他可见的面 ----------
  const summary = /^\/v1\/users\/([^/]+)\/summary$/.exec(c.url.pathname)
  if (summary) {
    const name = summary[1]!.toLowerCase()
    const user = USERNAME.test(name) ? await c.db.userByName(name) : null
    if (!user) return fail('not_found', 404)
    // `as=public`：本人预览别人看到的样子
    const own = q.get('as') !== 'public' && (await sessionUser(c)) === user.id
    const viewer: Viewer = own ? 'owner' : keyMatches(user.read_key, q.get('key')) ? 'key' : 'anon'
    const answer = async () => {
      const s = await publicSummary(c, user, viewer, q.get('range') ?? '30d')
      if (!s) return fail('bad_range')
      return json({ user: { username: user.username }, own, ...s }, 200, viewer === 'owner' ? {} : publicCache)
    }
    // 本人的应答不进公共缓存，也不占公开地址的限流额度
    return viewer === 'owner' ? answer() : guarded(c, answer)
  }

  // ---------- 徽章：/badge/<用户名>/<指标>.json 是数据，.svg 跳到画图的服务 ----------
  const b = /^\/badge\/([^/]+)\/([a-z]+)\.(json|svg)$/.exec(c.url.pathname)
  if (b) {
    const [name, metric, ext] = [b[1]!.toLowerCase(), b[2]!, b[3]!]
    if (!(METRICS as readonly string[]).includes(metric)) return fail('not_found', 404)
    if (ext === 'svg') {
      // 数据的参数（范围、时区、key）留给 .json，其余的（样式、颜色、图标）原样交给画图的服务
      const data = new URL(`/badge/${name}/${metric}.json`, c.origin)
      const render = new URL('/endpoint', SHIELDS)
      for (const [k, v] of q) (['range', 'tz', 'key'].includes(k) ? data : render).searchParams.set(k, v)
      render.searchParams.set('url', data.toString())
      return new Response(null, { status: 302, headers: { location: render.toString(), ...publicCache } })
    }
    return guarded(c, async () => {
      const user = USERNAME.test(name) ? await c.db.userByName(name) : null
      const viewer: Viewer = user && keyMatches(user.read_key, q.get('key')) ? 'key' : 'anon'
      const s = await publicSummary(c, user, viewer, q.get('range') ?? '30d', METRIC_FACET[metric as Metric])
      return json(badge(metric as Metric, s), 200, publicCache)
    })
  }

  // ---------- 卡片：自己画的 SVG ----------
  const k = /^\/card\/([^/]+)\/([a-z]+)\.svg$/.exec(c.url.pathname)
  if (k) {
    const [name, kind] = [k[1]!.toLowerCase(), k[2]!]
    if (!(CARDS as readonly string[]).includes(kind)) return fail('not_found', 404)
    return guarded(c, async () => {
      const user = USERNAME.test(name) ? await c.db.userByName(name) : null
      const viewer: Viewer = user && keyMatches(user.read_key, q.get('key')) ? 'key' : 'anon'
      const s = await publicSummary(c, user, viewer, q.get('range') ?? CARD_RANGE[kind as CardKind], CARD_FACET[kind as CardKind])
      const svg = card(kind as CardKind, s, {
        // 画进图里的用户名：只有合法的用户名才原样用（它本身只含字母数字下划线）
        username: USERNAME.test(name) ? name : '?',
        theme: pick<Theme>(q.get('theme'), THEMES, 'dark'),
        lang: pick<Lang>(q.get('lang'), LANGS, 'en'),
      })
      return new Response(svg, {
        headers: {
          'content-type': 'image/svg+xml; charset=utf-8',
          ...publicCache,
          // 直接打开这张图时它是一个文档：不许它加载或执行任何东西
          'content-security-policy': 'default-src \'none\'; style-src \'unsafe-inline\'',
          'x-content-type-options': 'nosniff',
        },
      })
    })
  }
  return null
}
