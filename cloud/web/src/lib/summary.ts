// 读一个账号的汇总，和从汇总推出图表要的序列。时区用浏览器的。
import type { Ref } from 'vue'
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { DayRow, Summary } from './api'
import { api } from './api'

/** 本地时间比 UTC 快多少分钟 */
export const TZ = -new Date().getTimezoneOffset()

export const PRESETS = ['7d', '30d', '90d', '365d', 'all'] as const

/** 范围参数是不是一个月（YYYY-MM） */
export const isMonth = (range: string) => /^\d{4}-\d{2}$/.test(range)

export interface Loaded {
  data: Ref<Summary | null>
  /** 错误代码（not_found、network……）；没出错是 null */
  error: Ref<unknown>
  loading: Ref<boolean>
}

/** 范围和项目写在地址里，刷新、分享都还是这一份；默认值（30 天、整个账号）不写 */
export function useFilters() {
  const route = useRoute()
  const router = useRouter()
  const read = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '')
  const write = (range: string, project: string) => void router.replace({ query: { ...(range !== '30d' ? { range } : {}), ...(project ? { project } : {}) } })
  const range = computed({ get: () => read('range') || '30d', set: (r: string) => write(r, read('project')) })
  const project = computed({ get: () => read('project'), set: (p: string) => write(read('range') || '30d', p) })
  return { range, project }
}

/** 汇总跟着 (用户名, 范围, 访客视角, 项目) 变；后发的请求先回来时，先发的结果不会盖上去 */
export function useSummary(username: Ref<string>, range: Ref<string>, asPublic?: Ref<boolean>, project?: Ref<string>): Loaded {
  const data = ref<Summary | null>(null)
  const error = ref<unknown>(null)
  const loading = ref(false)
  let seq = 0
  watch(
    [username, range, () => asPublic?.value ?? false, () => project?.value ?? ''],
    async ([name, r, pub, proj]) => {
      const mine = ++seq
      loading.value = true
      error.value = null
      try {
        const q = new URLSearchParams({ range: r, tz: String(TZ) })
        if (pub) q.set('as', 'public')
        if (proj) q.set('project', proj)
        const s = await api<Summary>('GET', `/v1/users/${encodeURIComponent(name)}/summary?${q}`)
        if (mine === seq) data.value = s
      } catch (e) {
        if (mine === seq) {
          error.value = e
          data.value = null
        }
      } finally {
        if (mine === seq) loading.value = false
      }
    },
    { immediate: true },
  )
  return { data, error, loading }
}

export interface Point {
  /** 这一段的第一天，YYYY-MM-DD */
  date: string
  tokens: number
  cost: number
}

const DAY = 86_400

/**
 * 范围里的每个本地日一个点，没数据的补 0；点太多（> 62）就按周合并。和卡片上的趋势图是同一个规则
 * （cloud/src/read/card.ts 的 dailySeries / trendCard）
 */
export function series(s: Summary): { points: Point[]; weekly: boolean } {
  const daily = s.activity?.daily ?? []
  const have = new Map<string, DayRow>(daily.map((d) => [d.date, d]))
  const tz = s.range.tz * 60
  const first = s.range.from > 0 ? Math.floor((s.range.from + tz) / DAY) : Math.floor(Date.parse(`${daily[0]?.date ?? '1970-01-01'}T00:00:00Z`) / 1000 / DAY)
  const last = Math.floor((s.range.to - 1 + tz) / DAY)
  let points: Point[] = []
  for (let d = first; d <= last && points.length < 3700; d++) {
    const date = new Date(d * DAY * 1000).toISOString().slice(0, 10)
    const row = have.get(date)
    points.push({ date, tokens: row?.total_tokens ?? 0, cost: row?.cost_usd ?? 0 })
  }
  const weekly = points.length > 62
  if (weekly) {
    const weeks: Point[] = []
    for (let i = 0; i < points.length; i += 7) {
      const chunk = points.slice(i, i + 7)
      weeks.push({ date: chunk[0]!.date, tokens: chunk.reduce((n, p) => n + p.tokens, 0), cost: chunk.reduce((n, p) => n + p.cost, 0) })
    }
    points = weeks
  }
  return { points, weekly }
}

/** 不小于 n 的"整"数（1 / 2 / 5 × 10^k），当纵轴的顶 */
export function niceMax(n: number): number {
  if (n <= 0) return 1
  const power = 10 ** Math.floor(Math.log10(n))
  const unit = n / power
  return (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10) * power
}
