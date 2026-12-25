// 年度报告的全部计算：一整年的 PricedSummary → YearReport（形状见 yearTypes.ts）。
// 纯函数，不读时钟也不读界面语言，同样的输入一定得到同样的报告和同样的性格。
import type { Provider, SessionInfo, Summary, Tokens } from '../api'
import { forest, sessionTitle } from './agents'
import type { PricedSessionRow, PricedSummary } from './pricing'
import { projectOf } from './project'
import { totalTokens } from './tokens'
import type {
  Chronotype,
  FunFact,
  FunFactId,
  PersonaId,
  Ranked,
  RingBar,
  SessionRecord,
  YearDay,
  YearMonth,
  YearReport,
} from './yearTypes'

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const TOP = 5
const MAX_DEBUTS = 8
const MAX_FACTS = 6

const sum = (xs: readonly number[]) => xs.reduce((a, x) => a + x, 0)
/** 分母是 0 时算 0：稀疏的年份不能冒出 NaN */
const ratio = (a: number, b: number) => (b > 0 ? a / b : 0)
const activeMs = (x: { model_ms: number; tool_ms: number }) => x.model_ms + x.tool_ms
/** 单个会话或单轮干了多久：同时跑的工具各计各的，加起来会超过实际经过的时间，所以以墙钟为上限 */
const workedMs = (x: { model_ms: number; tool_ms: number; wall_ms: number }) => Math.min(activeMs(x), x.wall_ms)
/** 全年 agent 干活的时间：工具时间里有一部分是在等人回答（user 类），那时没在干活 */
const workingMs = (s: PricedSummary) => Math.max(0, activeMs(s.totals) - (s.by_category.user?.ms ?? 0))

// ---- 日期：只在日期串上按 UTC 算，夏令时切换的那天（23 或 25 小时）也不会多一天少一天 ----

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const shiftDay = (date: string, n: number) => isoDay(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS)

function datesOf(year: number): string[] {
  const y = String(year).padStart(4, '0')
  const out: string[] = []
  for (let d = `${y}-01-01`; d.startsWith(y); d = shiftDay(d, 1)) out.push(d)
  return out
}

/** 时刻落在哪个本地日期，时区用 summary 分桶的那个，和 daily 对得上 */
function dateAt(iso: string | null | undefined, tzOffsetMin: number): string | null {
  const at = iso ? Date.parse(iso) : NaN
  return Number.isNaN(at) ? null : isoDay(at + tzOffsetMin * 60_000)
}

// ---- 名字的取舍 ----

/** 占位模型：日志里没写模型，或 harness 自己合成的消息。不是谁用过的模型，不进榜 */
const PLACEHOLDER_MODELS = new Set(['<synthetic>', 'unknown', ''])
const isRealModel = (m: string) => !PLACEHOLDER_MODELS.has(m)

/** 语法和 shell 内建：命令解析会把它们也当程序报上来，但没人觉得自己"用过 break" */
const NOT_PROGRAMS = new Set(
  ('if then else elif fi for foreach while until do done case esac function in select break continue return exit end ' +
    'begin process try catch finally param switch throw true false set unset export local declare readonly typeset ' +
    'source eval exec trap shift wait test shell').split(' '),
)

/** 像程序名：ASCII 字母、数字、下划线开头，里面没有空格、括号、引号，至少有一个字母。
 * 解析 shell 命令难免切出 `%{`、`*`、`; done)...` 这样的碎片，这里挡掉 */
function isProgram(name: string): boolean {
  return /^\w[\w.+-]*$/.test(name) && /[a-z]/i.test(name) && !NOT_PROGRAMS.has(name.toLowerCase())
}

/** 从大到小，同值按名字，结果才稳定。share 的分母由调用方给：榜外的也要算进去 */
function rank(entries: Iterable<readonly [string, number]>, total: number): Ranked[] {
  return [...entries]
    .filter(([, value]) => value > 0)
    .sort(([na, a], [nb, b]) => b - a || (na < nb ? -1 : 1))
    .slice(0, TOP)
    .map(([name, value]) => ({ name, value, share: ratio(value, total) }))
}

function maxBy<T>(xs: readonly T[], value: (x: T) => number): T | null {
  let best: T | null = null
  for (const x of xs) if (value(x) > (best ? value(best) : 0)) best = x
  return best
}

// ---- 日、月 ----

type Daily = PricedSummary['daily'][number]

/** 当天的主要 provider：先比 tokens；一个 token 都没报的日子也有活动，退回比步数 */
function mainProvider(d: Daily): Provider | null {
  let best: { p: string; tokens: number; steps: number } | null = null
  for (const [p, models] of Object.entries(d.by_provider ?? {})) {
    const aggs = Object.values(models)
    const x = { p, tokens: sum(aggs.map((m) => totalTokens(m.tokens))), steps: sum(aggs.map((m) => m.steps)) }
    if (!best || x.tokens > best.tokens || (x.tokens === best.tokens && x.steps > best.steps)) best = x
  }
  return best?.p ?? null
}

/** 有 turn 却没有一步模型（刚发出去就停了）的日子，日桶里没有 provider，从那天在用的会话里找 */
function providerFromRows(date: string, rows: readonly PricedSessionRow[], tzOffsetMin: number): Provider | null {
  const on = rows.filter((r) => {
    const from = dateAt(r.first_ts, tzOffsetMin)
    const to = dateAt(r.last_ts, tzOffsetMin)
    return from != null && to != null && from <= date && date <= to
  })
  return maxBy(on, (r) => r.turns)?.provider ?? null
}

function buildDays(year: number, byDate: Map<string, Daily>, rows: readonly PricedSessionRow[], tzOffsetMin: number): YearDay[] {
  return datesOf(year).map((date) => {
    const d = byDate.get(date)
    if (!d) return { date, turns: 0, tokens: 0, cost_usd: 0, active_ms: 0, provider: null }
    return { date, turns: d.turns, tokens: totalTokens(d.tokens), cost_usd: d.cost_usd, active_ms: activeMs(d), provider: mainProvider(d) ?? providerFromRows(date, rows, tzOffsetMin) }
  })
}

function buildMonths(days: YearDay[], byDate: Map<string, Daily>): YearMonth[] {
  return Array.from({ length: 12 }, (_, i) => {
    const inMonth = days.filter((d) => Number(d.date.slice(5, 7)) === i + 1)
    const models = new Map<string, number>()
    for (const d of inMonth) {
      for (const [m, a] of Object.entries(byDate.get(d.date)?.by_model ?? {})) {
        if (isRealModel(m)) models.set(m, (models.get(m) ?? 0) + totalTokens(a.tokens))
      }
    }
    return {
      month: i + 1,
      turns: sum(inMonth.map((d) => d.turns)),
      tokens: sum(inMonth.map((d) => d.tokens)),
      cost_usd: sum(inMonth.map((d) => d.cost_usd)),
      activeDays: inMonth.filter((d) => d.turns > 0).length,
      topModel: rank(models, 0)[0]?.name ?? null,
    }
  })
}

/** 连续和空档都从活跃日的间隔来：没到的日子、年初年尾的空白天然不算。一样长时取早的那段 */
function buildStreak(days: YearDay[]): YearReport['streak'] {
  let longest: YearReport['streak']['longest'] = null
  let longestBreak: YearReport['streak']['longestBreak'] = null
  let start = -1
  let prev = -1
  days.forEach((d, i) => {
    if (d.turns === 0) return
    if (prev < 0 || i - prev > 1) {
      const gap = i - prev - 1
      if (prev >= 0 && gap > (longestBreak?.days ?? 0)) {
        longestBreak = { days: gap, from: days[prev + 1]!.date, to: days[i - 1]!.date }
      }
      start = i
    }
    const run = i - start + 1
    if (run > (longest?.days ?? 0)) longest = { days: run, from: days[start]!.date, to: d.date }
    prev = i
  })
  return { longest, longestBreak }
}

// ---- 作息 ----

function chronotypeOf(hours: number[]): Chronotype {
  const total = sum(hours)
  const span = (from: number, n: number) => ratio(sum(Array.from({ length: n }, (_, i) => hours[(from + i) % 24]!)), total)
  // 人总要睡觉：正常作息里最安静的连续 6 小时只有百分之几。均匀分布是 25%，过了一半就看不出哪段是夜里了
  const quietest = Math.min(...hours.map((_, h) => span(h, 6)))
  if (total > 0 && quietest >= 0.125) return 'aroundTheClock'
  // 每段和"白天上班"的常见占比比，而不是互相比大小：白天这段最长，直接比总是它赢
  const candidates: [Chronotype, number][] = [
    ['nightOwl', span(23, 6) / 0.25],
    ['earlyBird', span(5, 4) / 0.25],
    ['evening', span(18, 5) / 0.4],
  ]
  const [type, score] = candidates.reduce((a, b) => (b[1] > a[1] ? b : a))
  return score >= 1 ? type : 'daytime'
}

function buildRhythm(s: PricedSummary): YearReport['rhythm'] {
  const hours = Array<number>(24).fill(0)
  const weekdays = Array<number>(7).fill(0)
  for (const c of s.hourly) {
    hours[c.hour]! += c.turns
    weekdays[c.weekday]! += c.turns
  }
  const total = sum(hours)
  return {
    hours,
    weekdays,
    peakHour: hours.indexOf(Math.max(...hours)),
    peakWeekday: weekdays.indexOf(Math.max(...weekdays)),
    // 0:00 到 5:00 之前，即 0、1、2、3、4 这五个小时
    nightShare: ratio(sum(hours.slice(0, 5)), total),
    weekendShare: ratio(weekdays[5]! + weekdays[6]!, total),
    chronotype: chronotypeOf(hours),
  }
}

// ---- 会话纪录 ----

/** 同一个快照存在几个路径下时 summary 会给几行，id（内容哈希）相同，留一行 */
function uniqueRows(rows: readonly PricedSessionRow[]): PricedSessionRow[] {
  return [...new Map(rows.map((r) => [r.id, r])).values()]
}

function projectLabel(s: { cwd?: string | null; repo?: string | null }): string | null {
  const p = projectOf(s)
  return p.key ? p.label : null
}

function buildRecords(
  s: PricedSummary,
  rows: PricedSessionRow[],
  bySession: Map<string, SessionInfo>,
): YearReport['records'] {
  const infoById = new Map([...bySession.values()].map((x) => [x.id, x]))
  const rowById = new Map(rows.map((r) => [r.id, r]))
  const tops = rows.filter((r) => !r.parent_session)

  const record = (r: PricedSessionRow, value: number): SessionRecord => {
    const info = infoById.get(r.id)
    return {
      id: r.id,
      title: (info && sessionTitle(info)) ?? r.title,
      project: projectLabel(r),
      value,
    }
  }
  // 纪录先在人开的会话里找，一个都没有才轮到子 agent
  const best = (value: (r: PricedSessionRow) => number): SessionRecord | null => {
    const r = maxBy(tops, value) ?? maxBy(rows, value)
    return r && record(r, value(r))
  }

  return {
    longest: best(workedMs),
    biggest: best((r) => totalTokens(r.tokens)),
    mostAgents: mostAgents(rowById, bySession),
    longestTurn: longestTurn(s, tops.length ? tops : rows, rowById, record),
  }
}

/**
 * 派出子 agent 最多的会话，隔几层的都算在最顶上的会话头上，归拢和侧栏是同一个 forest。
 * parent_session 是会话名，汇总的行只有快照 id，两者只有会话列表能对上：没有列表就给 null，不猜
 */
function mostAgents(
  rowById: Map<string, PricedSessionRow>,
  bySession: Map<string, SessionInfo>,
): SessionRecord | null {
  const { top, kids } = forest([...bySession.values()], bySession)
  // 只数这一年有活动的
  const count = (s: SessionInfo) => (kids.get(s.id) ?? []).filter((k) => rowById.has(k.id)).length
  const best = maxBy(top, count)
  return best && { id: best.id, title: sessionTitle(best), project: projectLabel(best), value: count(best) }
}

/**
 * 单轮干活时间最长。汇总里没有每一轮的明细，能看到的只有墙钟最慢的几轮和只有一轮的会话。
 * 干活时间不超过墙钟，所以看得见的最长者只要不短于榜上最后一轮的墙钟，就没有更长的了；证明不了就是 null，不把"看得见的里面最长"说成最长
 */
function longestTurn(
  s: PricedSummary,
  scope: PricedSessionRow[],
  rowById: Map<string, PricedSessionRow>,
  record: (r: PricedSessionRow, value: number) => SessionRecord,
): SessionRecord | null {
  const inScope = new Set(scope.map((r) => r.id))
  const seen = scope.filter((r) => r.turns === 1).map((row) => ({ row, ms: workedMs(row) }))
  const slow = s.turn_durations.slowest
  for (const t of slow) {
    const row = rowById.get(t.session_id)
    if (row && inScope.has(row.id)) seen.push({ row, ms: Math.min(t.active_ms, t.wall_ms) })
  }
  const best = maxBy(seen, (x) => x.ms)
  if (!best) return null
  const allVisible = s.totals.turns <= slow.length
  if (!allVisible && best.ms < (slow[slow.length - 1]?.wall_ms ?? Infinity)) return null
  return record(best.row, best.ms)
}

// ---- 趣味换算 ----

/** 英文里一个 token 大约 0.75 个词（OpenAI 的 token 计数说明给的经验值）。代码和中日文会偏离，所以只用来说个量级 */
const WORDS_PER_TOKEN = 0.75
/** 《战争与和平》Maude 英译本约 587,000 词 */
const WAR_AND_PEACE_WORDS = 587_000
/** 普通人打字的速度，约每分钟 40 词 */
const TYPING_WPM = 40

type FactKind = 'output' | 'time' | 'money' | 'human' | 'limits' | 'craft'

/**
 * min：低于它就没意思，不放。ref：稀松平常的量，出奇的程度是超出它几个数量级，
 * 这样"几万次 git"和"几百本书"这种单位不同的数才能排在一起
 */
const FACT_RULES: Record<FunFactId, { kind: FactKind; min: number; ref: number }> = {
  novels: { kind: 'output', min: 1, ref: 1 },
  typing: { kind: 'output', min: 1, ref: 10 },
  workdays: { kind: 'time', min: 1, ref: 10 },
  // 并行 2 个就已经少见，参考值取得低
  parallel: { kind: 'time', min: 1, ref: 0.05 },
  cacheSaved: { kind: 'money', min: 1, ref: 100 },
  gitRuns: { kind: 'craft', min: 10, ref: 500 },
  searches: { kind: 'craft', min: 20, ref: 500 },
  edits: { kind: 'craft', min: 20, ref: 1000 },
  failures: { kind: 'limits', min: 10, ref: 200 },
  compactions: { kind: 'limits', min: 3, ref: 20 },
  interrupts: { kind: 'human', min: 3, ref: 20 },
  // 拦截很少发生，一次就值得说
  reviewsBlocked: { kind: 'human', min: 1, ref: 1 },
}

function buildFacts(s: PricedSummary, activeDays: number): FunFact[] {
  const t = s.totals
  const words = t.tokens.output * WORDS_PER_TOKEN
  const working = workingMs(s)
  const all: FunFact[] = [
    { id: 'novels', value: words / WAR_AND_PEACE_WORDS },
    { id: 'typing', value: words / TYPING_WPM / 60 / 24 },
    { id: 'workdays', value: working / (8 * HOUR_MS) },
    { id: 'parallel', value: ratio(working, activeDays * DAY_MS) },
    { id: 'cacheSaved', value: t.nocache_usd - t.cost_usd },
    { id: 'gitRuns', value: s.programs.git?.n ?? 0 },
    { id: 'failures', value: t.tool_failures, extra: ratio(t.tool_failures, t.tool_calls) },
    { id: 'compactions', value: t.signals.compactions },
    { id: 'interrupts', value: t.signals.interrupts },
    { id: 'reviewsBlocked', value: t.review.blocked, extra: t.review.reviews },
    { id: 'searches', value: s.by_category.search?.calls ?? 0 },
    { id: 'edits', value: s.by_category.edit?.calls ?? 0 },
  ]
  const surprise = (f: FunFact) => Math.log10(f.value / FACT_RULES[f.id].ref)
  const ranked = all.filter((f) => f.value >= FACT_RULES[f.id].min).sort((a, b) => surprise(b) - surprise(a))
  // 先每一类出一条最突出的，再用剩下的补满：不然会连着六个计数器
  const seen = new Set<FactKind>()
  const first: FunFact[] = []
  const rest: FunFact[] = []
  for (const f of ranked) {
    const { kind } = FACT_RULES[f.id]
    ;(seen.has(kind) ? rest : first).push(f)
    seen.add(kind)
  }
  return [...first, ...rest].slice(0, MAX_FACTS)
}

// ---- 性格 ----

/** 到 notable 记 1 分（算得上特点），到 extreme 记 2 分（少有人到） */
const linear = (v: number, notable: number, extreme: number) => 1 + (v - notable) / (extreme - notable)
/** 没有上限的计数用对数：翻倍的意义不随基数变，一个离谱的大数也不会压倒一切 */
const logarithmic = (v: number, notable: number, extreme: number) =>
  v > 0 ? 1 + Math.log(v / notable) / Math.log(extreme / notable) : 0

/** 有效个数（逆 Simpson 指数）：十个模型里只有一个常用，算出来接近 1，不会因为试过很多就算多面手 */
function effectiveCount(values: number[]): number {
  const total = sum(values)
  return total > 0 ? 1 / sum(values.map((v) => (v / total) ** 2)) : 0
}

function quantile(values: number[], q: number): number {
  const xs = [...values].sort((a, b) => a - b)
  return xs[Math.min(xs.length - 1, Math.floor(xs.length * q))] ?? 0
}

/** 一两天的数据里什么占比都很极端（周六装上试了试就成了"周末战士"），不够这些就不下判断 */
const PERSONA_MIN_DAYS = 5
const PERSONA_MIN_TURNS = 30

function pickPersona(s: PricedSummary, r: Omit<YearReport, 'persona'>, rows: PricedSessionRow[]): PersonaId {
  if (r.totals.activeDays < PERSONA_MIN_DAYS || r.totals.turns < PERSONA_MIN_TURNS) return 'steady'
  // 习惯看人开的会话；子 agent 的长短、轮数不是人决定的
  const tops = rows.filter((x) => !x.parent_session)
  const active = tops.map(activeMs)
  const topTurns = sum(tops.map((x) => x.turns))
  const tokensOf = (aggs: Record<string, { tokens: Tokens }>) =>
    Object.entries(aggs)
      .filter(([name]) => isRealModel(name))
      .map(([, a]) => totalTokens(a.tokens))
  const { chronotype, nightShare, weekendShare } = r.rhythm

  // 顺序只在同分时起作用
  const scores: [PersonaId, number][] = [
    // 平均每个会话派 1 个就算常派，5 个是把自己当调度
    ['commander', logarithmic(ratio(r.totals.subagents, tops.length), 1, 5)],
    // 每天都来，一个月算得上，一整年到头
    ['streaker', logarithmic(r.streak.longest?.days ?? 0, 30, 365)],
    // 要长（最长的那一成干活超过 2 小时）也要塞满过上下文，两者平均：只有一次挂机很久的不算
    ['marathoner', (Math.min(3, logarithmic(quantile(active, 0.9) / HOUR_MS, 2, 8)) + Math.min(3, linear(ratio(sum(tops.map((x) => x.compactions)), tops.length), 0.5, 2))) / 2],
    // 一天开很多个，而且多数几分钟就完
    ['sprinter', quantile(active, 0.5) <= 5 * 60_000 ? logarithmic(ratio(tops.length, r.totals.activeDays), 6, 20) : 0],
    // 和时段类型说法要一致：页面上不能一边写"白天型"一边叫夜猫子
    ['nightOwl', chronotype === 'nightOwl' || chronotype === 'aroundTheClock' ? linear(nightShare, 0.2, 0.45) : 0],
    // 均匀分布就有 2/7 = 0.286
    ['weekendWarrior', linear(weekendShare, 0.36, 0.6)],
    ['polyglot', Math.max(linear(effectiveCount(tokensOf(s.by_model)), 4, 8), linear(effectiveCount(tokensOf(s.by_provider)), 2, 3.5))],
    // 人主动插手的次数按人开的会话的轮数算
    ['backseatDriver', linear(ratio(s.totals.signals.steers + s.totals.signals.interrupts, topTurns), 0.08, 0.25)],
    // Codex 几乎什么都走 shell，九成并不稀奇，所以起点定得高
    ['shellWizard', linear(ratio(s.by_category.shell?.calls ?? 0, r.totals.toolCalls), 0.8, 1)],
    // 只用一个模型是最常见的情形，最多给到 1.2 分，有别的特点就让位
    ['loyalist', Math.min(1.2, linear(r.models[0]?.share ?? 0, 0.9, 1))],
  ]
  const [id, score] = scores.reduce((a, b) => (b[1] > a[1] ? b : a))
  return score >= 1 ? id : 'steady'
}

// ---- 对外 ----

/**
 * s 是按 `from=YYYY-01-01&to=YYYY-12-31` 请求来的汇总，today 是本地日期 YYYY-MM-DD。
 * bySession 是会话列表（lib/sessions.ts）：只有它能把子 agent 对到派它的会话上，不给的话 records.mostAgents 是 null
 */
export function buildYearReport(
  s: PricedSummary,
  year: number,
  today: string,
  bySession: Map<string, SessionInfo> = new Map(),
): YearReport {
  const byDate = new Map(s.daily.map((d) => [d.date, d]))
  const rows = uniqueRows(s.sessions)
  const days = buildDays(year, byDate, rows, s.tz_offset_min)
  const last = days[days.length - 1]!.date
  const ongoing = today >= days[0]!.date && today <= last
  const activeDays = days.filter((d) => d.turns > 0).length

  const tokens = totalTokens(s.totals.tokens)
  const models = new Map(
    Object.entries(s.by_model)
      .filter(([m, a]) => isRealModel(m) && totalTokens(a.tokens) > 0)
      .map(([m, a]) => [m, totalTokens(a.tokens)]),
  )
  const tools = Object.entries(s.by_tool).map(([name, a]) => [name, a.calls] as const)
  const programs = Object.entries(s.programs)
    .filter(([name]) => isProgram(name))
    .map(([name, u]) => [name, u.n] as const)
  const skills = Object.entries(s.skills).map(([name, u]) => [name, u.n] as const)

  // 项目按键归并（同名的两个目录是两个项目），tokens 用没去重的行：分母是总 tokens，两边同一口径
  const projects = new Map<string, { label: string; tokens: number }>()
  for (const r of s.sessions) {
    const p = projectOf(r)
    if (!p.key) continue
    const had = projects.get(p.key)
    if (had) had.tokens += totalTokens(r.tokens)
    else projects.set(p.key, { label: p.label, tokens: totalTokens(r.tokens) })
  }

  const report: Omit<YearReport, 'persona'> = {
    year,
    ongoing,
    through: ongoing ? today : last,
    totals: {
      sessions: rows.length,
      subagents: rows.filter((r) => r.parent_session).length,
      turns: s.totals.turns,
      toolCalls: s.totals.tool_calls,
      tokens,
      outputTokens: s.totals.tokens.output,
      cost_usd: s.totals.cost_usd,
      unpricedTokens: s.totals.unpriced_tokens,
      stalePrices: s.pricing === 'snapshot',
      active_ms: workingMs(s),
      activeDays,
      projects: projects.size,
      models: models.size,
    },
    days,
    months: buildMonths(days, byDate),
    streak: buildStreak(days),
    // 一个 token 都没报的年份退回按轮数挑
    busiestDay: maxBy(days, (d) => d.tokens) ?? maxBy(days, (d) => d.turns),
    rhythm: buildRhythm(s),
    models: rank(models, tokens),
    providers: rank(Object.entries(s.by_provider).map(([p, a]) => [p, totalTokens(a.tokens)] as const), tokens),
    tools: rank(tools, sum(tools.map(([, n]) => n))),
    programs: rank(programs, sum(programs.map(([, n]) => n))),
    skills: rank(skills, sum(skills.map(([, n]) => n))),
    projects: [...projects.values()]
      .filter((p) => p.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens || (a.label < b.label ? -1 : 1))
      .slice(0, TOP)
      .map((p) => ({ name: p.label, value: p.tokens, share: ratio(p.tokens, tokens) })),
    noProjectShare: tokens > 0 ? Math.max(0, 1 - sum([...projects.values()].map((p) => p.tokens)) / tokens) : 0,
    debuts: buildDebuts(s.daily, models),
    records: buildRecords(s, rows, bySession),
    facts: buildFacts(s, activeDays),
  }
  return { ...report, persona: pickPersona(s, report, rows) }
}

function buildDebuts(daily: readonly Daily[], models: Map<string, number>): YearReport['debuts'] {
  const first = new Map<string, string>()
  for (const d of [...daily].sort((a, b) => (a.date < b.date ? -1 : 1))) {
    for (const [m, a] of Object.entries(d.by_model)) {
      if (models.has(m) && !first.has(m) && totalTokens(a.tokens) > 0) first.set(m, d.date)
    }
  }
  return [...first]
    .sort(([a], [b]) => models.get(b)! - models.get(a)! || (a < b ? -1 : 1))
    .slice(0, MAX_DEBUTS)
    .map(([model, date]) => ({ model, date }))
    .sort((a, b) => (a.date === b.date ? models.get(b.model)! - models.get(a.model)! : a.date < b.date ? -1 : 1))
}

/** 有活动就至少这么长，看得出那天来过 */
const MIN_BAR = 0.06

/**
 * 长度取平方根：每天的 tokens 相差两三个数量级，线性画只剩最忙的几根，其余贴着圈看不见；
 * 取对数又把忙和闲压得差不多长。平方根下中等的日子约占最忙那天的两成，忙的仍然突出
 */
export function yearRing(days: YearDay[]): RingBar[] {
  const max = Math.max(0, ...days.map((d) => d.tokens))
  return days.map((d, i) => ({
    date: d.date,
    angle: (i / days.length) * 2 * Math.PI,
    length: d.turns > 0 ? Math.max(MIN_BAR, Math.sqrt(ratio(d.tokens, max))) : 0,
    provider: d.provider,
  }))
}

/** 没指定年份时看哪年：最近有数据的那年。一月里先看去年，新的一年才几天，没什么可讲 */
export function defaultYear(years: readonly number[], today: string): number {
  const now = Number(today.slice(0, 4))
  const january = today.slice(5, 7) === '01'
  return january && years.includes(now - 1) ? now - 1 : (years[0] ?? now)
}

/** 能选的年份，新的在前。available 是全部数据的首尾时刻，按本地时区落到年；中间没有数据的年也在 */
export function yearsOf(available: Summary['available']): number[] {
  const [from, to] = available
  if (!from || !to) return []
  const first = new Date(from).getFullYear()
  const last = new Date(to).getFullYear()
  if (Number.isNaN(first) || Number.isNaN(last)) return []
  return Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => last - i)
}
