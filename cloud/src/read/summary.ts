// 一个账号在一段时间里的汇总。主页、报表、徽章、卡片都只从 `summarize` 取数，
// 它按访问者看得到的面裁剪：看不到的面在结果里根本不存在，下游不用（也不能）再判断一遍。

import type { Db } from '../db.ts'
import type { Prices, Tokens } from './pricing.ts'
import { pricesOf, totalTokens } from './pricing.ts'
import type { Range } from './range.ts'
import { dateOf } from './range.ts'
import type { Facet } from './visibility.ts'

export interface Totals {
  tokens: Tokens
  total_tokens: number
  /** 等价费用（美元），不是账单 */
  cost_usd: number
  /** 价格目录里没有的模型的 tokens：它们没算进 cost_usd */
  unpriced_tokens: number
  steps: number
  sessions: number
  turns: number
  tool_calls: number
  tool_failures: number
  wall_ms: number
  /** 编辑工具增删的行数、字符数 */
  lines_added: number
  lines_removed: number
  chars_added: number
  chars_removed: number
  /** 有活动的本地日数 */
  active_days: number
}

export interface ModelRow {
  model: string
  /** 给人看的名字 */
  label: string
  total_tokens: number
  cost_usd: number
  unpriced: boolean
  steps: number
}

export interface ProviderRow {
  provider: string
  total_tokens: number
  cost_usd: number
  sessions: number
  turns: number
  wall_ms: number
}

export interface DayRow {
  /** 本地日期 YYYY-MM-DD */
  date: string
  total_tokens: number
  cost_usd: number
  sessions: number
  turns: number
  wall_ms: number
  lines_added: number
  lines_removed: number
  chars_added: number
  chars_removed: number
}

/** 改动量的四个数：活动表、合计和每天的行里都有 */
export const CHURN = ['lines_added', 'lines_removed', 'chars_added', 'chars_removed'] as const
const zeroChurn = () => ({ lines_added: 0, lines_removed: 0, chars_added: 0, chars_removed: 0 })

export interface HeatCell {
  /** 0 = 周一 */
  weekday: number
  hour: number
  turns: number
}

export interface Summary {
  range: { key: string, from: number, to: number, tz: number }
  /** 这份结果里有哪些面 */
  facets: Facet[]
  /** 只算了这一个项目；null 是整个账号。一个面都看不到时也是 null：不告诉来的人有没有这个项目 */
  project: string | null
  totals?: Totals & { previous: Pick<Totals, 'total_tokens' | 'cost_usd' | 'sessions' | 'wall_ms' | (typeof CHURN)[number]> | null }
  models?: ModelRow[]
  providers?: ProviderRow[]
  activity?: { daily: DayRow[], heatmap: HeatCell[] }
}

const zeroTokens = (): Tokens => ({ input: 0, output: 0, cache_read: 0, cache_write: 0, cache_write_1h: 0, reasoning: 0 })

function addTokens(into: Tokens, t: Tokens) {
  for (const k of Object.keys(into) as (keyof Tokens)[]) into[k] += t[k]
}

/** `m[k]`，没有就先放一个 */
function slot<K, V>(m: Map<K, V>, k: K, make: () => V): V {
  let v = m.get(k)
  if (v === undefined) m.set(k, (v = make()))
  return v
}

/** 一期的合计：用量按 (日, 模型) 折算费用再相加，所以跨了调价日的范围也按当天的价算 */
async function totalsOf(db: Db, prices: Prices, userId: number, from: number, to: number, tz: number, project: string | null) {
  const [usage, activity] = await Promise.all([db.usageByDay(userId, from, to, tz, project), db.activityByDay(userId, from, to, tz, project)])
  const totals: Totals = { tokens: zeroTokens(), total_tokens: 0, cost_usd: 0, unpriced_tokens: 0, steps: 0, sessions: 0, turns: 0, tool_calls: 0, tool_failures: 0, wall_ms: 0, ...zeroChurn(), active_days: 0 }
  const models = new Map<string, ModelRow>()
  const providers = new Map<string, ProviderRow>()
  const days = new Map<number, DayRow>()
  const provider = (name: string) => slot(providers, name, () => ({ provider: name, total_tokens: 0, cost_usd: 0, sessions: 0, turns: 0, wall_ms: 0 }))
  const day = (n: number) => slot(days, n, () => ({ date: dateOf(n), total_tokens: 0, cost_usd: 0, sessions: 0, turns: 0, wall_ms: 0, ...zeroChurn() }))

  for (const u of usage) {
    const n = totalTokens(u)
    const { cost, unpriced } = prices.price(u.model, u, u.day * 86_400 - tz, (u.day + 1) * 86_400 - tz)
    addTokens(totals.tokens, u)
    totals.total_tokens += n
    totals.cost_usd += cost
    totals.steps += u.steps
    if (unpriced) totals.unpriced_tokens += n
    const m = slot(models, u.model, () => ({ model: u.model, label: prices.label(u.model), total_tokens: 0, cost_usd: 0, unpriced: false, steps: 0 }))
    m.total_tokens += n
    m.cost_usd += cost
    m.steps += u.steps
    m.unpriced ||= unpriced
    const p = provider(u.provider)
    p.total_tokens += n
    p.cost_usd += cost
    const d = day(u.day)
    d.total_tokens += n
    d.cost_usd += cost
  }
  for (const a of activity) {
    totals.sessions += a.sessions
    totals.turns += a.turns
    totals.tool_calls += a.tool_calls
    totals.tool_failures += a.tool_failures
    totals.wall_ms += a.wall_ms
    const p = provider(a.provider)
    p.sessions += a.sessions
    p.turns += a.turns
    p.wall_ms += a.wall_ms
    const d = day(a.day)
    d.sessions += a.sessions
    d.turns += a.turns
    d.wall_ms += a.wall_ms
    for (const k of CHURN) {
      totals[k] += a[k]
      d[k] += a[k]
    }
  }
  totals.active_days = days.size
  const byTokens = <T extends { total_tokens: number }>(rows: Iterable<T>) => [...rows].sort((a, b) => b.total_tokens - a.total_tokens)
  return {
    totals,
    models: byTokens(models.values()),
    providers: byTokens(providers.values()),
    daily: [...days.entries()].sort((a, b) => a[0] - b[0]).map(([, d]) => d),
  }
}

/**
 * `facets` 是访问者看得到的面（read/visibility.ts 的 visibleFacets）。一个都看不到就不查库。
 * 结果里只有这些面的数据。`project` 给了名字就只算那一个项目的
 */
export async function summarize(db: Db, userId: number, range: Range, facets: Facet[], now: number, project: string | null = null): Promise<Summary> {
  const out: Summary = { range: { key: range.key, from: range.from, to: range.to, tz: range.tz / 60 }, facets, project: facets.length ? project : null }
  if (!facets.length) return out
  const has = (f: Facet) => facets.includes(f)
  const prices = await pricesOf(db, now)
  const current = await totalsOf(db, prices, userId, range.from, range.to, range.tz, project)

  if (has('totals')) {
    const prev = range.previous && (await totalsOf(db, prices, userId, range.previous.from, range.previous.to, range.tz, project)).totals
    out.totals = {
      ...current.totals,
      previous: prev
        ? { total_tokens: prev.total_tokens, cost_usd: prev.cost_usd, sessions: prev.sessions, wall_ms: prev.wall_ms, ...Object.fromEntries(CHURN.map(k => [k, prev[k]])) as Record<(typeof CHURN)[number], number> }
        : null,
    }
  }
  if (has('models')) out.models = current.models
  if (has('providers')) out.providers = current.providers
  if (has('activity')) {
    const slots = await db.turnsByWeekHour(userId, range.from, range.to, range.tz, project)
    out.activity = {
      daily: current.daily,
      // slot 0 是本地周四 0 点；换成周一为 0
      heatmap: slots.map(s => ({ weekday: (Math.floor(s.slot / 24) + 3) % 7, hour: s.slot % 24, turns: s.turns })).sort((a, b) => a.weekday - b.weekday || a.hour - b.hour),
    }
  }
  return out
}
