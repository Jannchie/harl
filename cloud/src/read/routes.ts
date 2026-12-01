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
/** 交给画图服务的外观参数；别的一概不转——尤其不能让人借这个地址给它塞一个别的 `url` */
const SHIELD_PARAMS = ['style', 'color', 'label', 'labelColor', 'logo', 'logoColor', 'icon', 'iconColor']
/** 公开的应答在边缘和浏览器里留多久：可见性改了、key 换了，最多这么久之后生效 */
const PUBLIC_TTL = 300

const USERNAME = /^[a-z0-9_]{3,20}$/

function pick<T extends string>(v: string | null, allowed: readonly T[], fallback: T): T {
  return (allowed as readonly string[]).includes(v ?? '') ? (v as T) : fallback
}

type EdgeCache = { match: (r: Request) => Promise<Response | undefined>, put: (r: Request, s: Response) => Promise<void> }

/**
 * 公开地址的两道闸：先看边缘缓存里有没有同样的应答，没有再过限流，都过了才去查库。
 * 一次汇总要扫这个账号在范围里的全部行，不拦着的话换着参数刷就能把数据库的读配额耗光。
 *
 * - `params` 是决定应答的那几个参数，已经规范化过；缓存键只由路径和它们拼成，
 *   多带一个没用的参数、换个大小写、把时区写成小数都不会各占一份缓存。
 * - `limitKey` 是限流按什么算。页面的接口按来源；徽章和卡片是嵌在别处的图，来取它们的是画图的服务和
 *   图片代理——所有人共用那几个出口地址——所以按"取的是谁的图"算，一个人的图被刷不连累别人的。
 *
 * 本地开发和测试里没有这两样东西，直接放行
 */
async function guarded(c: Ctx, params: Record<string, string>, limitKey: string, make: () => Promise<Response>): Promise<Response> {
  const cache = (globalThis as { caches?: { default?: EdgeCache } }).caches?.default
  const url = new URL(c.url.pathname.toLowerCase(), c.origin)
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v)
  const key = new Request(url)
  const hit = await cache?.match(key)
  if (hit) return hit
  if (c.readLimit && !(await c.readLimit.limit({ key: limitKey })).success) return fail('slow_down', 429)
  const res = await make()
  if (cache && res.status === 200) await cache.put(key, res.clone())
  return res
}

/** 数据的参数：范围、时区、只读 key。时区写成什么样都先夹成整数分钟 */
function dataParams(q: URLSearchParams, range: string) {
  return { range, tz: String(tzSeconds(q.get('tz')) / 60), key: q.get('key') ?? '' }
}

/** 按访问者裁剪过的汇总；`only` 是这次要用的面（徽章和卡片各只要一个）。没有这个用户、范围写错了都是 null */
async function publicSummary(c: Ctx, user: User | null, viewer: Viewer, rangeKey: string, only?: Facet): Promise<Summary | null> {
  if (!user) return null
  const visible = visibleFacets(parseVisibility(user.visibility), viewer)
  // 看不到活动面的人只能问粗的范围（见 range.ts）：不然合计挪着范围和时区一减，就是每天、每小时的数
  const range = parseRange(rangeKey, tzSeconds(c.url.searchParams.get('tz')), c.now, visible.includes('activity'))
  if (!range) return null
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
    if (!USERNAME.test(name)) return fail('not_found', 404)
    const rangeKey = q.get('range') ?? '30d'
    const answer = async (user: User | null, viewer: Viewer, cache: Record<string, string>) => {
      if (!user) return fail('not_found', 404)
      const s = await publicSummary(c, user, viewer, rangeKey)
      if (!s) return fail('bad_range')
      return json({ user: { username: user.username }, own: viewer === 'owner', ...s }, 200, cache)
    }

    // 登录着的人：按账号限流（没带 Cookie 的请求走不到查库这一步）。看的是自己就不进公共缓存——
    // `as=public` 的预览也是：刚改完可见性就来看，看到的得是改过之后的，不是缓存里五分钟前的那份
    const uid = await sessionUser(c)
    if (uid !== null) {
      if (c.readLimit && !(await c.readLimit.limit({ key: `user:${uid}` })).success) return fail('slow_down', 429)
      const user = await c.db.userByName(name)
      if (user?.id === uid) return answer(user, q.get('as') === 'public' ? 'anon' : 'owner', {})
    }
    return guarded(c, dataParams(q, rangeKey), c.ip, async () => {
      const user = await c.db.userByName(name)
      return answer(user, user && keyMatches(user.read_key, q.get('key')) ? 'key' : 'anon', publicCache)
    })
  }

  // ---------- 徽章：/badge/<用户名>/<指标>.json 是数据，.svg 跳到画图的服务 ----------
  const b = /^\/badge\/([^/]+)\/([a-z]+)\.(json|svg)$/.exec(c.url.pathname)
  if (b) {
    const [name, metric, ext] = [b[1]!.toLowerCase(), b[2]!, b[3]!]
    if (!(METRICS as readonly string[]).includes(metric)) return fail('not_found', 404)
    if (ext === 'svg') {
      // 数据的参数（范围、时区、key）留给 .json，外观的参数交给画图的服务
      const data = new URL(`/badge/${name}/${metric}.json`, c.origin)
      const render = new URL('/endpoint', SHIELDS)
      for (const [k, v] of q) {
        if (['range', 'tz', 'key'].includes(k)) data.searchParams.set(k, v)
        else if (SHIELD_PARAMS.includes(k)) render.searchParams.set(k, v)
      }
      render.searchParams.set('url', data.toString())
      return new Response(null, { status: 302, headers: { location: render.toString(), ...publicCache } })
    }
    // 不合法的用户名不会有账号：不查库，也不占谁的限流额度
    if (!USERNAME.test(name)) return json(badge(metric as Metric, null), 200, publicCache)
    const rangeKey = q.get('range') ?? '30d'
    return guarded(c, dataParams(q, rangeKey), `embed:${name}`, async () => {
      const user = await c.db.userByName(name)
      const viewer: Viewer = user && keyMatches(user.read_key, q.get('key')) ? 'key' : 'anon'
      const s = await publicSummary(c, user, viewer, rangeKey, METRIC_FACET[metric as Metric])
      return json(badge(metric as Metric, s), 200, publicCache)
    })
  }

  // ---------- 卡片：自己画的 SVG ----------
  const k = /^\/card\/([^/]+)\/([a-z]+)\.svg$/.exec(c.url.pathname)
  if (k) {
    const [name, kind] = [k[1]!.toLowerCase(), k[2]!]
    if (!(CARDS as readonly string[]).includes(kind)) return fail('not_found', 404)
    const known = USERNAME.test(name)
    const look = { theme: pick<Theme>(q.get('theme'), THEMES, 'dark'), lang: pick<Lang>(q.get('lang'), LANGS, 'en') }
    const rangeKey = q.get('range') ?? CARD_RANGE[kind as CardKind]
    const draw = (s: Summary | null) => new Response(
      // 画进图里的用户名：只有合法的用户名才原样用（它本身只含字母数字下划线）
      card(kind as CardKind, s, { username: known ? name : '?', ...look }),
      {
        headers: {
          'content-type': 'image/svg+xml; charset=utf-8',
          ...publicCache,
          // 直接打开这张图时它是一个文档：不许它加载或执行任何东西
          'content-security-policy': 'default-src \'none\'; style-src \'unsafe-inline\'',
          'x-content-type-options': 'nosniff',
        },
      },
    )
    if (!known) return draw(null)
    return guarded(c, { ...dataParams(q, rangeKey), ...look }, `embed:${name}`, async () => {
      const user = await c.db.userByName(name)
      const viewer: Viewer = user && keyMatches(user.read_key, q.get('key')) ? 'key' : 'anon'
      return draw(await publicSummary(c, user, viewer, rangeKey, CARD_FACET[kind as CardKind]))
    })
  }
  return null
}
