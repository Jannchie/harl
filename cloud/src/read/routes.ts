// 读的接口：一个账号的汇总（主页和报表用）、徽章、卡片。除了本人看自己，都是不用登录的公开地址——
// 能看到什么由 visibility.ts 定，这里只负责认出访问者是谁、把范围和样式的参数读对。
//
// 徽章和卡片不看 Cookie：它们是嵌在别处的图，本人在制作页里预览到的必须和别人看到的一样。

import type { HeatScale } from 'harl-ui/heat-scale'
import { HEAT_SCALES } from 'harl-ui/heat-scale'
import type { Ctx } from '../auth/session.ts'
import { sessionUser } from '../auth/session.ts'
import type { Project, User } from '../db.ts'
import { PROJECT_NAME } from '../db.ts'
import { fail, json } from '../http.ts'
import type { Metric } from './badge.ts'
import { badge, METRIC_FACET, METRICS } from './badge.ts'
import type { CardKind, Chart, Lang, Mode, Theme } from './card.ts'
import { card, CARD_FACETS, CARD_RANGE, CARDS, CHARTS, LANGS, MODES, THEMES } from './card.ts'
import { parseRange, tzSeconds } from './range.ts'
import type { Summary } from './summary.ts'
import { summarize } from './summary.ts'
import type { Facet, Viewer } from './visibility.ts'
import { keyMatches, levelVisible, parseLevel, parseVisibility, projectVisibility, visibleFacets } from './visibility.ts'

/** 画徽章的服务。徽章的 .svg 地址只是跳到它那里 */
const SHIELDS = 'https://shields.jannchie.com'
/** 交给画图服务的外观参数；别的一概不转——尤其不能让人借这个地址给它塞一个别的 `url` */
const SHIELD_PARAMS = ['style', 'color', 'label', 'labelColor', 'label_color', 'logo', 'logoColor', 'logo_color', 'icon', 'iconColor']
/** 公开的应答在边缘和浏览器里留多久：可见性改了、key 换了，最多这么久之后生效 */
const PUBLIC_TTL = 300

/**
 * 一个账号每分钟最多算这么多次汇总，别人来读的和本人自己读的各算各的。
 *
 * 一次汇总要扫这个账号在范围里的全部行，这才是要护住的东西。`READS` 那个绑定是近似的：每个机房、每个实例各数各的，
 * 实测每秒十几次的请求一次都拦不到，只挡得住洪水。这一道数在数据库里，是准的，而且不管请求从多少个地址来——
 * 缓存里没有的参数组合才走到这里，正常的访问（几个范围、几张图）一分钟用不到几次。
 */
const SCANS_PER_MINUTE = 60

const USERNAME = /^[a-z0-9_]{3,20}$/

function pick<T extends string>(v: string | null, allowed: readonly T[], fallback: T): T {
  return (allowed as readonly string[]).includes(v ?? '') ? (v as T) : fallback
}

type EdgeCache = { match: (r: Request) => Promise<Response | undefined>, put: (r: Request, s: Response) => Promise<void> }

/**
 * 公开地址的头两道闸：先看边缘缓存里有没有同样的应答，没有再过 `READS` 这道近似的限流，都过了才去查库。
 * 一次汇总要扫这个账号在范围里的全部行，不拦着的话换着参数刷就能把数据库的读配额耗光。
 * 这道限流不碰数据库，用来在洪水到库之前把它挡掉；准的那一道在真要扫表之前，见 SCANS_PER_MINUTE。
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

/** 不可能是项目名的一个值：地址上写了 project、但写的不是一个合规的名字 */
const NO_SUCH_PROJECT = '?'

/**
 * 地址上的 `project`：没带、带了个空的都是 null（整个账号）；合规的名字是它的小写；别的一律是 NO_SUCH_PROJECT。
 * 缓存键和取数都只用这里的结果。两处各读各的会对不上——空的 `project=` 和不带是同一个缓存键，取数时却当成
 * "问了一个不存在的项目"，谁都能拿它把别人公开的徽章刷成 private；先转小写再比也不行，有的字符转完小写才变成字母
 * （U+212A 开尔文符号转成 k）。名字合规之后只有 ASCII，这时再转小写才是安全的
 */
export function parseProject(raw: string | null): string | null {
  if (raw === null || raw === '') return null
  return PROJECT_NAME.test(raw) ? raw.toLowerCase() : NO_SUCH_PROJECT
}

const projectParam = (q: URLSearchParams) => parseProject(q.get('project'))

/** parseProject 认出来的名字对应的项目；没有（或者名字不合规）是 undefined */
export function findProject(projects: Project[], asked: string | null): Project | undefined {
  return asked === null || asked === NO_SUCH_PROJECT ? undefined : projects.find(p => p.name.toLowerCase() === asked)
}

/** 地址上决定取哪份数据的两个参数：项目（已经过 parseProject）和时区（秒） */
const whereOf = (q: URLSearchParams) => ({ project: projectParam(q), tz: tzSeconds(q.get('tz')) })

/** 数据的参数：范围、时区、只读 key、项目。时区写成什么样都先夹成整数分钟 */
function dataParams(q: URLSearchParams, range: string) {
  return { range, tz: String(tzSeconds(q.get('tz')) / 60), key: q.get('key') ?? '', project: projectParam(q) ?? '' }
}

/** 这一分钟的额度用完了 */
export const BUSY = Symbol('busy')
const busy = () => fail('slow_down', 429)

/**
 * 按访问者裁剪过的汇总；`where` 是项目（parseProject 的结果）和时区。`only` 是这次要用的面（徽章只要一个，卡片要一到两个）。没有这个用户、范围写错了都是 null。
 * `own` 是本人在看自己（包括"以访客身份预览"）：额度和别人来读的分开，别人把这个账号刷满了，本人照样看得到。
 *
 * 问了项目就只算那一个项目，看得到哪些面由这个项目自己的级别定（见 projectVisibility）。
 * 没有这个项目和"有，但对你不公开"是同一个样子——一个面都看不到——不然换着名字试就能知道别人有哪些项目。
 * `projects` 是调用的人已经查好的项目列表，没给就在这里查
 */
export async function publicSummary(
  c: Ctx,
  user: User | null,
  viewer: Viewer,
  rangeKey: string,
  where: { project: string | null, tz: number },
  opts: { only?: Facet[], own?: boolean, projects?: Project[] } = {},
): Promise<Summary | null | typeof BUSY> {
  if (!user) return null
  const asked = where.project
  const account = parseVisibility(user.visibility)
  let visible = visibleFacets(account, viewer)
  let project: string | null = null
  if (asked !== null) {
    const known = asked === NO_SUCH_PROJECT ? undefined : findProject(opts.projects ?? await c.db.projectsOf(user.id), asked)
    visible = known ? visibleFacets(projectVisibility(account, parseLevel(known.level)), viewer) : []
    project = known?.name ?? null
  }
  // 看不到活动面的人只能问粗的范围（见 range.ts）：不然合计挪着范围和时区一减，就是每天、每小时的数
  const range = parseRange(rangeKey, where.tz, c.now, visible.includes('activity'))
  if (!range) return null
  const facets = opts.only ? visible.filter(f => opts.only!.includes(f)) : visible
  // 什么都看不到就不查库，也不占额度；要查的才记数
  if (facets.length && !(await c.db.take(`${opts.own ? 'own' : 'read'}:${user.id}`, c.now, SCANS_PER_MINUTE))) return BUSY
  return summarize(c.db, user.id, range, facets, c.now, project)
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
    const answer = async (user: User | null, viewer: Viewer, cache: Record<string, string>, own = false) => {
      if (!user) return fail('not_found', 404)
      const projects = await c.db.projectsOf(user.id)
      const s = await publicSummary(c, user, viewer, rangeKey, whereOf(q), { own, projects })
      if (s === BUSY) return busy()
      if (!s) return fail('bad_range')
      // 这个访问者能单独打开的项目，页面拿它做筛选
      const open = projects.filter(p => levelVisible(parseLevel(p.level), viewer)).map(p => p.name)
      // 绑定的 GitHub 是验证过的身份，本人没关掉就显示
      const github = user.github_id != null && user.github_shown ? user.github_login : null
      return json({ user: { username: user.username, github }, own: viewer === 'owner', projects: open, ...s }, 200, cache)
    }

    // 登录着的人：按账号限流（没带 Cookie 的请求走不到查库这一步）。看的是自己就不进公共缓存——
    // `as=public` 的预览也是：刚改完可见性就来看，看到的得是改过之后的，不是缓存里五分钟前的那份
    const uid = await sessionUser(c)
    if (uid !== null) {
      if (c.readLimit && !(await c.readLimit.limit({ key: `user:${uid}` })).success) return fail('slow_down', 429)
      const user = await c.db.userByName(name)
      if (user?.id === uid) return answer(user, q.get('as') === 'public' ? 'anon' : 'owner', {}, true)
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
      // 数据的参数（范围、时区、key、项目）和语言留给 .json，外观的参数交给画图的服务
      const data = new URL(`/badge/${name}/${metric}.json`, c.origin)
      const render = new URL('/endpoint', SHIELDS)
      for (const [k, v] of q) {
        if (['range', 'tz', 'key', 'lang', 'project'].includes(k)) data.searchParams.set(k, v)
        else if (SHIELD_PARAMS.includes(k)) render.searchParams.set(k, v)
      }
      render.searchParams.set('url', data.toString())
      return new Response(null, { status: 302, headers: { location: render.toString(), ...publicCache } })
    }
    // 不合法的用户名不会有账号：不查库，也不占谁的限流额度
    const lang = pick<Lang>(q.get('lang'), LANGS, 'en')
    if (!USERNAME.test(name)) return json(badge(metric as Metric, null, lang), 200, publicCache)
    const rangeKey = q.get('range') ?? '30d'
    return guarded(c, { ...dataParams(q, rangeKey), lang }, `embed:${name}`, async () => {
      const user = await c.db.userByName(name)
      const viewer: Viewer = user && keyMatches(user.read_key, q.get('key')) ? 'key' : 'anon'
      const s = await publicSummary(c, user, viewer, rangeKey, whereOf(q), { only: [METRIC_FACET[metric as Metric]] })
      return s === BUSY ? busy() : json(badge(metric as Metric, s, lang), 200, publicCache)
    })
  }

  // ---------- 卡片：自己画的 SVG ----------
  const k = /^\/card\/([^/]+)\/([a-z]+)\.svg$/.exec(c.url.pathname)
  if (k) {
    const [name, kind] = [k[1]!.toLowerCase(), k[2]!]
    if (!(CARDS as readonly string[]).includes(kind)) return fail('not_found', 404)
    const known = USERNAME.test(name)
    // chart、mode、scale 不认识的值当没写；没写的不进缓存键，和写了默认值的是两份缓存，无妨
    const chart = (CHARTS as readonly string[]).includes(q.get('chart') ?? '') ? q.get('chart') as Chart : undefined
    const mode = (MODES as readonly string[]).includes(q.get('mode') ?? '') ? q.get('mode') as Mode : undefined
    const scale = (HEAT_SCALES as readonly string[]).includes(q.get('scale') ?? '') ? q.get('scale') as HeatScale : undefined
    const look = { theme: pick<Theme>(q.get('theme'), THEMES, 'dark'), lang: pick<Lang>(q.get('lang'), LANGS, 'en'), ...(chart ? { chart } : {}), ...(mode ? { mode } : {}), ...(scale ? { scale } : {}) }
    const rangeKey = q.get('range') ?? CARD_RANGE[kind as CardKind]
    const draw = (s: Summary | null) => new Response(
      // 画进图里的用户名：只有合法的用户名才原样用（它本身只含字母数字下划线）。项目名只在看得到这个项目时才有
      card(kind as CardKind, s, { username: known ? name : '?', project: s?.project, ...look }),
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
      const s = await publicSummary(c, user, viewer, rangeKey, whereOf(q), { only: CARD_FACETS[kind as CardKind] })
      return s === BUSY ? busy() : draw(s)
    })
  }
  return null
}
