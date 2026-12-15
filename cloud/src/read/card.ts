// 卡片：自己画的 SVG，给 README 和个人页面用。徽章只能放一个标签一个值，这里是放得下图的那几种。
//
// 版式统一：深色（或白色）圆角底，左上角图标加标题，右上角是谁的、什么范围。
// 指标卡（tokens / cost / time / sessions）左边一个大数、和上一期比的涨跌、一行补充，右边一张小图：
// 改动卡（lines / chars）同样的版式，大数是新增和删除两个数，图是新增朝上、删除朝下的柱子。
// 虚线网格、右侧刻度、峰值用空心点标出数值、最后一个点是带光圈的实心点。
//
// 图的规矩（dataviz）：文字用文字色，不用系列色；两个以上的系列一定有图例；相邻的色块之间留 2px 的底色；
// 柱子朝数据的一端是圆角、贴基线的一端是直的；量的大小用同一个色相由浅到深。分类色是用校验脚本跑过的。
// 嵌在别人页面里的图没法量字宽，所以排版只用"左对齐"和"右对齐到一条线"；大数和单位放在同一个 <text> 里让它自己接上，
// 唯一按字数估宽度的是涨跌那颗胶囊（只有箭头、数字和 %）。

import { compact, duration, esc, usd } from './format.ts'
import type { DayRow, Summary } from './summary.ts'
import { CHURN } from './summary.ts'
import type { Facet } from './visibility.ts'

export const CARDS = ['tokens', 'cost', 'time', 'sessions', 'lines', 'chars', 'summary', 'models', 'trend', 'heatmap'] as const
export type CardKind = (typeof CARDS)[number]

/**
 * 每种卡片要哪些面。指标卡的数和图都从活动面（按天）来，合计面只用来算和上一期比的涨跌
 * （合计不会比活动面更严，见 visibility.ts；范围是 all 时没有上一期，就没有涨跌）
 */
export const CARD_FACETS: Record<CardKind, Facet[]> = {
  tokens: ['activity', 'totals'],
  cost: ['activity', 'totals'],
  time: ['activity', 'totals'],
  sessions: ['activity', 'totals'],
  lines: ['activity', 'totals'],
  chars: ['activity', 'totals'],
  summary: ['totals'],
  models: ['models'],
  trend: ['activity'],
  heatmap: ['activity'],
}
/** 没指定范围时：热力图看一年，其余看 30 天 */
export const CARD_RANGE: Record<CardKind, string> = { tokens: '30d', cost: '30d', time: '30d', sessions: '30d', lines: '30d', chars: '30d', summary: '30d', models: '30d', trend: '30d', heatmap: '365d' }

export const THEMES = ['dark', 'light'] as const
export type Theme = (typeof THEMES)[number]
export const LANGS = ['en', 'zh-CN', 'ja'] as const
export type Lang = (typeof LANGS)[number]

/** 指标卡右边那张小图画成什么：折线或柱子（`chart=`）。改动卡固定是上下两组柱子 */
export const CHARTS = ['line', 'bar'] as const
export type Chart = (typeof CHARTS)[number]
/** 没写 `chart=` 时各张指标卡的样子：tokens、费用是折线，时长、会话数是柱子 */
export const CHART_DEFAULT = { tokens: 'line', cost: 'line', time: 'bar', sessions: 'bar' } as const satisfies Record<string, Chart>
/** 图上每个点是这一段的量，还是到这一段为止的累计（`mode=`）。指标卡和改动卡都认，默认每段的量 */
export const MODES = ['daily', 'cumulative'] as const
export type Mode = (typeof MODES)[number]

interface Palette {
  bg: string
  line: string
  grid: string
  text: string
  text2: string
  text3: string
  groove: string
  /** 最后一个点的实心圆 */
  dot: string
  /** 涨跌胶囊的底 */
  pill: string
  /** 每种卡片一个强调色：图标和图用它，文字不用 */
  accent: Record<'tokens' | 'cost' | 'time' | 'sessions' | 'blue' | 'models', string>
  /** 改动卡的新增、删除 */
  added: string
  removed: string
  /** 分类色，按这个顺序发，不循环：第 6 个起并进"其他" */
  series: string[]
  other: string
  /** 同一个色相由浅到深（深色主题是由暗到亮），4 档，和 ui/src/tokens.css 的 --heat-1…4 相同 */
  ramp: string[]
}

const PALETTE: Record<Theme, Palette> = {
  dark: {
    bg: '#0a0a0b',
    line: '#26262b',
    grid: '#3a3a40',
    text: '#f4f4f5',
    text2: '#a1a1aa',
    text3: '#71717a',
    groove: '#1f1f23',
    dot: '#ffffff',
    pill: '#1c1c20',
    accent: { tokens: '#f5b544', cost: '#4cd69b', time: '#a78bfa', sessions: '#38bdf8', blue: '#4f8fe6', models: '#f472b6' },
    added: '#4ade80',
    removed: '#f87171',
    series: ['#4f8fe6', '#ae4e22', '#1cab93', '#bb8b1c', '#cf6f96'],
    other: '#6b6b70',
    ramp: ['#184f95', '#327dd8', '#7db1ef', '#cde2fb'],
  },
  light: {
    bg: '#ffffff',
    line: '#e4e4e7',
    grid: '#d4d4d8',
    text: '#18181b',
    text2: '#52525b',
    text3: '#71717a',
    groove: '#ececef',
    dot: '#18181b',
    pill: '#f4f4f5',
    accent: { tokens: '#c7860a', cost: '#13a06b', time: '#7c5ce6', sessions: '#0284c7', blue: '#2a78d6', models: '#d9709a' },
    added: '#1a9e52',
    removed: '#d94848',
    series: ['#2a78d6', '#c45920', '#12a594', '#d6960a', '#d9709a'],
    other: '#8f8f94',
    ramp: ['#9ec5f4', '#4c92e8', '#2161b1', '#0d366b'],
  },
}

const WORDS: Record<Lang, Record<string, string>> = {
  'en': {
    tokens: 'Tokens', cost: 'Est. cost', sessions: 'Sessions', time: 'Agent time', models: 'Models', overview: 'Overview', activity: 'Activity',
    perDay: 'Tokens per day', perWeek: 'Tokens per week', perMonth: 'Tokens per month', other: 'Other', private: 'private', all: 'all time', days: 'last {n} days',
    less: 'less', more: 'more', none: 'no data', avg: 'avg', peakOn: 'Peak {v} on {d}', activeDays: '{d} active days', perActive: '{v} per active day', sessionsDays: '{s} sessions · {d} active days', perSession: '{t} turns · {v} tokens per session', lines: 'Lines changed', chars: 'Characters changed', netDays: 'Net {n} · {d} days with edits', tokensTotal: '{v} tokens',
  },
  'zh-CN': {
    tokens: 'Tokens', cost: '等价费用', sessions: '会话', time: 'Agent 时长', models: '模型', overview: '概览', activity: '活动',
    perDay: '每日 tokens', perWeek: '每周 tokens', perMonth: '每月 tokens', other: '其他', private: '未公开', all: '全部', days: '最近 {n} 天',
    less: '少', more: '多', none: '没有数据', avg: '均值', peakOn: '峰值 {v}（{d}）', activeDays: '{d} 个活跃日', perActive: '每个活跃日 {v}', sessionsDays: '{s} 个会话 · {d} 个活跃日', perSession: '每个会话 {t} 轮 · {v} tokens', lines: '改动行数', chars: '改动字符数', netDays: '净增 {n} · {d} 天有改动', tokensTotal: '{v} tokens',
  },
  'ja': {
    tokens: 'トークン', cost: '相当費用', sessions: 'セッション', time: 'Agent 時間', models: 'モデル', overview: '概要', activity: 'アクティビティ',
    perDay: '日別トークン', perWeek: '週別トークン', perMonth: '月別トークン', other: 'その他', private: '非公開', all: '全期間', days: '直近 {n} 日',
    less: '少', more: '多', none: 'データなし', avg: '平均', peakOn: 'ピーク {v}（{d}）', activeDays: 'アクティブ {d} 日', perActive: 'アクティブ日あたり {v}', sessionsDays: '{s} セッション · アクティブ {d} 日', perSession: 'セッションあたり {t} ターン · {v} トークン', lines: '変更行数', chars: '変更文字数', netDays: '純増 {n} · 編集した日 {d} 日', tokensTotal: '{v} トークン',
  },
}

export interface CardOptions {
  username: string
  /** 只算了一个项目时它的名字，写在右上角 */
  project?: string | null
  theme: Theme
  lang: Lang
  /** 不写是这张卡默认的样子（CHART_DEFAULT） */
  chart?: Chart
  mode?: Mode
}

/** 累计：每个点加上它前面的全部 */
function running(values: number[]): number[] {
  let run = 0
  return values.map(v => (run += v))
}

const FONT = `-apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei', 'Noto Sans', sans-serif`
const NUM = 'style="font-variant-numeric: tabular-nums"'
const PAD = 18
const WIDTH = 500
/** 头部下面、正文开始的地方 */
const TOP = 44

/** 16×16 的线框图标，全用 path（热力图的测试按 <rect> 数格子） */
const ICONS: Record<CardKind, string> = {
  tokens: 'M8 1.5 14.5 5 8 8.5 1.5 5Z M1.5 8 8 11.5 14.5 8 M1.5 11 8 14.5 14.5 11',
  cost: 'M8 1.5a6.5 6.5 0 1 1 0 13a6.5 6.5 0 1 1 0-13 M10.2 5.9c-.4-.7-1.2-1.1-2.2-1.1-1.2 0-2.1.6-2.1 1.6 0 2.2 4.4 1.1 4.4 3.4 0 1-.9 1.7-2.3 1.7-1.1 0-1.9-.4-2.3-1.2 M8 3.6v1.2 M8 11.4v1.1',
  time: 'M8 1.5a6.5 6.5 0 1 1 0 13a6.5 6.5 0 1 1 0-13 M8 4.6V8l2.4 1.5',
  sessions: 'M3 2.5h10a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5H7.5L4.5 14v-2.5H3A1.5 1.5 0 0 1 1.5 10V4A1.5 1.5 0 0 1 3 2.5Z M5 6h6 M5 8.5h4',
  lines: 'M2 4.5h5 M4.5 2v5 M9 11.5h5 M12.5 2.5l-9 11',
  chars: 'M3 4V2.5h10V4 M8 2.5v11 M6 13.5h4',
  summary: 'M2 2h5v5H2Z M9 2h5v5H9Z M2 9h5v5H2Z M9 9h5v5H9Z',
  models: 'M8 1.5 14 4.8v6.4L8 14.5 2 11.2V4.8Z M2 4.8 8 8l6-3.2 M8 8v6.5',
  trend: 'M2.5 14.5V9.5 M6.2 14.5V5 M9.8 14.5V7.5 M13.5 14.5V2',
  heatmap: 'M3.5 2.5h9a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2Z M1.5 6.5h13 M5 1v3 M11 1v3',
}

interface Head {
  kind: CardKind
  title: string
  accent: string
}

const f1 = (n: number) => Number(n.toFixed(1))

function text(x: number, y: number, s: string, attrs: string): string {
  return `<text x="${f1(x)}" y="${f1(y)}" ${attrs}>${esc(s)}</text>`
}

/** 范围的写法：最近 N 天 / 全部 / 原样（2026-11、2026-W48） */
function rangeText(key: string, w: Record<string, string>): string {
  const days = /^(\d+)d$/.exec(key)
  if (days) return w.days!.replace('{n}', days[1]!)
  return key === 'all' ? w.all! : key
}

/** 右上角那行：谁的、哪个项目、什么范围 */
const whoOf = (o: CardOptions) => [`@${o.username}`, ...(o.project ? [o.project] : [])].join(' · ')

/**
 * 估一段字的宽度。只给按内容定宽度的卡片（日历图）用来算"至少要多宽"，宁宽勿窄：
 * 中日文按一个字号宽，大写字母和 @ 偏宽，i、l、点和空格偏窄，其余按 0.58 个字号
 */
function estimate(s: string, size: number): number {
  let em = 0
  for (const ch of s) {
    if (ch.codePointAt(0)! >= 0x2E80) em += 1
    else if (/[A-Z@mwMW]/.test(ch)) em += 0.72
    else if (/[ilj.,·'|!: ]/.test(ch)) em += 0.32
    else em += 0.58
  }
  return Math.ceil(em * size * 1.05)
}

/** 外框和头部：左边图标和标题，右边是谁的、哪个项目、什么范围。body 画在 y = TOP 以下 */
function frame(width: number, height: number, p: Palette, o: CardOptions, head: Head, range: string, body: string): string {
  const who = whoOf(o)
  const label = ['harl', head.title, who, range].join(' · ')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(label)}" font-family="${FONT}">`
    + `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="14" fill="${p.bg}" stroke="${p.line}"/>`
    + `<path d="${ICONS[head.kind]}" transform="translate(${PAD} 15)" fill="none" stroke="${head.accent}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`
    + text(PAD + 23, 28, head.title, `font-size="13" font-weight="500" fill="${p.text2}"`)
    + text(width - PAD, 28, `${who} · ${range}`, `font-size="11" fill="${p.text3}" text-anchor="end"`)
    + body
    + `</svg>`
}

/** 看不到（或没有这个用户）时的卡片：尺寸和正常的一样，嵌它的页面不会跳 */
function hidden(width: number, height: number, p: Palette, o: CardOptions, head: Head, w: Record<string, string>): string {
  const body = text(width / 2, (height + TOP) / 2, w.private!, `font-size="13" fill="${p.text3}" text-anchor="middle"`)
  return frame(width, height, p, o, head, '—', body)
}

// ---------- 数据：范围里的每一天，长了按周、按月并 ----------

type Field = Exclude<keyof DayRow, 'date'>
const FIELDS: Field[] = ['total_tokens', 'cost_usd', 'sessions', 'turns', 'wall_ms', ...CHURN]

/** 一天全是 0 */
function emptyDay(date: string): DayRow {
  return { date, ...Object.fromEntries(FIELDS.map(k => [k, 0])) } as DayRow
}

/** 范围里的每个本地日（没数据的补 0），按日期升序 */
function dailySeries(s: Summary): DayRow[] {
  const have = new Map(s.activity!.daily.map(d => [d.date, d]))
  const day = 86_400
  const tz = s.range.tz * 60
  // all 的 from 是 0：从第一天有数据的那天画起
  const first = s.range.from > 0 ? Math.floor((s.range.from + tz) / day) : Math.floor(Date.parse(`${s.activity!.daily[0]?.date ?? '1970-01-01'}T00:00:00Z`) / 1000 / day)
  const last = Math.floor((s.range.to - 1 + tz) / day)
  const out: DayRow[] = []
  for (let d = first; d <= last && out.length < 3700; d++) {
    const date = new Date(d * day * 1000).toISOString().slice(0, 10)
    out.push(have.get(date) ?? emptyDay(date))
  }
  return out
}

type Unit = 'day' | 'week' | 'month'

/** 一张小图放不下太多根柱子、太多个点：三个月以内按天，两年以内按周，再长按月。月的 date 是 `YYYY-MM` */
function bucketed(days: DayRow[]): { unit: Unit, rows: DayRow[] } {
  if (days.length <= 92) return { unit: 'day', rows: days }
  const merge = (group: DayRow[], date: string): DayRow => {
    const row = emptyDay(date)
    for (const d of group) for (const k of FIELDS) row[k] += d[k]
    return row
  }
  if (days.length <= 731) {
    const rows: DayRow[] = []
    for (let i = 0; i < days.length; i += 7) rows.push(merge(days.slice(i, i + 7), days[i]!.date))
    return { unit: 'week', rows }
  }
  const months = new Map<string, DayRow[]>()
  for (const d of days) {
    const m = d.date.slice(0, 7)
    months.set(m, [...(months.get(m) ?? []), d])
  }
  return { unit: 'month', rows: [...months].map(([m, group]) => merge(group, m)) }
}

const tick = (date: string, unit: Unit) => (unit === 'month' ? date : date.slice(5))

/** 刻度的上限：1、1.2、1.5、2、2.5、3、4、5、6、8 乘 10 的幂里第一个不小于它的 */
function niceMax(v: number): number {
  if (v <= 0) return 1
  const e = 10 ** Math.floor(Math.log10(v))
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * e >= v * 0.9999) return m * e
  return 10 * e
}

/** 单调的三次曲线（Fritsch–Carlson）：过每个点、不冲过相邻两点的高低，0 不会画到基线下面 */
function smooth(pts: [number, number][]): string {
  const n = pts.length
  if (n < 3) return `M${pts.map(([x, y]) => `${f1(x)} ${f1(y)}`).join('L')}`
  const dx: number[] = []
  const m: number[] = []
  for (let i = 0; i < n - 1; i++) {
    dx.push(pts[i + 1]![0] - pts[i]![0])
    m.push((pts[i + 1]![1] - pts[i]![1]) / dx[i]!)
  }
  const t = [m[0]!]
  for (let i = 1; i < n - 1; i++) {
    const [a, b] = [m[i - 1]!, m[i]!]
    t.push(a * b <= 0 ? 0 : (3 * (dx[i - 1]! + dx[i]!)) / ((2 * dx[i]! + dx[i - 1]!) / a + (dx[i]! + 2 * dx[i - 1]!) / b))
  }
  t.push(m[n - 2]!)
  let d = `M${f1(pts[0]![0])} ${f1(pts[0]![1])}`
  for (let i = 0; i < n - 1; i++) {
    const [[x0, y0], [x1, y1]] = [pts[i]!, pts[i + 1]!]
    const h = dx[i]! / 3
    d += `C${f1(x0 + h)} ${f1(y0 + t[i]! * h)} ${f1(x1 - h)} ${f1(y1 - t[i + 1]! * h)} ${f1(x1)} ${f1(y1)}`
  }
  return d
}

interface Plot {
  x0: number
  x1: number
  top: number
  base: number
  /** 右侧刻度右对齐到的那条线 */
  axis: number
}

/** 网格、刻度和横轴的日期。max 那条和一半那条是虚线，基线是实线 */
function grid(plot: Plot, p: Palette, max: number, fmt: (v: number) => string, ticks: string[]): string {
  const { x0, x1, top, base, axis } = plot
  const mid = (top + base) / 2
  const dash = (y: number) => `<line x1="${x0}" y1="${f1(y) + 0.5}" x2="${x1}" y2="${f1(y) + 0.5}" stroke="${p.grid}" stroke-dasharray="2 4"/>`
  const label = (y: number, s: string) => text(axis, y + 3.5, s, `font-size="10" fill="${p.text3}" text-anchor="end" ${NUM}`)
  const xs = ticks.length >= 3 ? [[x0, ticks[0]!, 'start'], [(x0 + x1) / 2, ticks[Math.floor((ticks.length - 1) / 2)]!, 'middle'], [x1, ticks.at(-1)!, 'end']] as const : [[x0, ticks[0] ?? '', 'start'], [x1, ticks.at(-1) ?? '', 'end']] as const
  return dash(top) + dash(mid)
    + `<line x1="${x0}" y1="${base + 0.5}" x2="${x1}" y2="${base + 0.5}" stroke="${p.line}"/>`
    + label(top, fmt(max)) + label(base, '0')
    + xs.map(([x, s, anchor]) => text(x, base + 16, s, `font-size="10" fill="${p.text3}" text-anchor="${anchor}" ${NUM}`)).join('')
}

/** 带数值的点：空心圈加上方的数字。数字夹在图的左右两端之内 */
function peakMark(x: number, y: number, label: string, plot: Plot, p: Palette, accent: string, hollow = true): string {
  const lx = Math.max(plot.x0 + 12, Math.min(plot.x1 - 12, x))
  return (hollow ? `<circle cx="${f1(x)}" cy="${f1(y)}" r="3.5" fill="${p.bg}" stroke="${accent}" stroke-width="1.5"/>` : '')
    + text(lx, y - 9, label, `font-size="11" font-weight="600" fill="${p.text}" text-anchor="middle" ${NUM}`)
}

/** 最后一个点："现在"的竖线、光圈和实心点 */
function nowMark(x: number, y: number, plot: Plot, p: Palette, accent: string): string {
  return `<line x1="${f1(x) + 0.5}" y1="${plot.top - 4}" x2="${f1(x) + 0.5}" y2="${plot.base}" stroke="${p.grid}"/>`
    + `<circle cx="${f1(x)}" cy="${f1(y)}" r="8" fill="${accent}" fill-opacity="0.16" stroke="${accent}" stroke-opacity="0.5"/>`
    + `<circle cx="${f1(x)}" cy="${f1(y)}" r="3.5" fill="${p.dot}"/>`
}

/** 折线加渐隐的面积。peak 给了就在最高点标出数值 */
function lineChart(values: number[], ticks: string[], plot: Plot, p: Palette, accent: string, fmt: (v: number) => string, peak: boolean): string {
  const max = niceMax(Math.max(...values, 0))
  const n = values.length
  const x = (i: number) => (n === 1 ? (plot.x0 + plot.x1) / 2 : plot.x0 + (i * (plot.x1 - plot.x0)) / (n - 1))
  const y = (v: number) => plot.base - (v / max) * (plot.base - plot.top)
  const pts = values.map((v, i) => [x(i), y(v)] as [number, number])
  const line = smooth(pts)
  const area = `${line}L${f1(x(n - 1))} ${plot.base}L${f1(x(0))} ${plot.base}Z`
  let marks = ''
  if (peak) {
    const top = values.indexOf(Math.max(...values))
    if (values[top]! > 0) marks += peakMark(x(top), y(values[top]!), fmt(values[top]!), plot, p, accent, top !== n - 1)
  }
  marks += nowMark(x(n - 1), y(values[n - 1]!), plot, p, accent)
  return `<defs><linearGradient id="fade-${accent.slice(1)}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${accent}" stop-opacity="0.3"/><stop offset="1" stop-color="${accent}" stop-opacity="0.02"/></linearGradient></defs>`
    + grid(plot, p, max, fmt, ticks)
    + `<path d="${area}" fill="url(#fade-${accent.slice(1)})"/>`
    + `<path d="${line}" fill="none" stroke="${accent}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`
    + marks
}

/** 柱状：最高的那根用实色并标出数值，其余半透明；虚线是均值（累计的图没有均值，avg 传 false） */
function barChart(values: number[], ticks: string[], plot: Plot, p: Palette, accent: string, fmt: (v: number) => string, w: Record<string, string>, showAvg = true): string {
  const max = niceMax(Math.max(...values, 0))
  const n = values.length
  const band = (plot.x1 - plot.x0) / n
  // 相邻的柱子之间至少留 2px 底色，柱宽封顶 14px
  const barW = Math.max(1, Math.min(14, band - 2))
  const y = (v: number) => plot.base - (v / max) * (plot.base - plot.top)
  const top = values.indexOf(Math.max(...values))
  const bars = values.map((v, i) => {
    if (v <= 0) return ''
    const h = Math.max(2, plot.base - y(v))
    const x = plot.x0 + i * band + (band - barW) / 2
    const r = Math.min(3, barW / 2, h)
    const d = `M${f1(x)} ${plot.base}V${f1(plot.base - h + r)}a${f1(r)} ${f1(r)} 0 0 1 ${f1(r)} -${f1(r)}h${f1(barW - 2 * r)}a${f1(r)} ${f1(r)} 0 0 1 ${f1(r)} ${f1(r)}V${plot.base}Z`
    return `<path class="bar" d="${d}" fill="${accent}"${i === top ? '' : ' fill-opacity="0.45"'}/>`
  }).join('')
  const avg = values.reduce((a, b) => a + b, 0) / Math.max(1, n)
  const ay = y(avg)
  const avgLine = showAvg && avg > 0
    ? `<line x1="${plot.x0}" y1="${f1(ay) + 0.5}" x2="${plot.x1}" y2="${f1(ay) + 0.5}" stroke="${p.text3}" stroke-dasharray="4 3"/>`
      // 离上下两个刻度太近就不写字，只留线
      + (ay - plot.top > 11 && plot.base - ay > 11 ? text(plot.axis, ay + 3.5, w.avg!, `font-size="10" fill="${p.text3}" text-anchor="end"`) : '')
    : ''
  const peak = values[top]! > 0 ? peakMark(plot.x0 + top * band + band / 2, y(values[top]!), fmt(values[top]!), plot, p, accent, false) : ''
  return grid(plot, p, max, fmt, ticks) + bars + avgLine + peak
}

// ---------- 指标卡：大数、涨跌、补充一行，右边一张小图 ----------

type MetricKind = 'tokens' | 'cost' | 'time' | 'sessions'

const HOUR = 3_600_000
/** 大数拆成数字和单位：1.4B → 1.4 + B，157h → 157 + h，$2.2K → $2.2 + K */
function split(s: string): [string, string] {
  const m = /^(\$?[\d.]+)(.*)$/.exec(s)
  return m ? [m[1]!, m[2]!] : [s, '']
}

/** 涨跌的胶囊：箭头用强调色，数字用文字色。返回它和占掉的宽度 */
function pill(x: number, y: number, now: number, before: number, p: Palette, accent: string): [string, number] {
  const pct = ((now - before) / before) * 100
  const n = Math.abs(pct) >= 1000 ? '999+' : String(Math.round(Math.abs(pct)))
  // 12px 的字：箭头约 8px、空格 3.5px、等宽数字 7px、% 10px，两边各留 7px
  const width = Math.round(14 + 8 + 3.5 + n.length * 7 + 10)
  return [
    `<rect x="${x}" y="${y - 13.5}" width="${width}" height="19" rx="6" fill="${p.pill}"/>`
    + `<text x="${x + 7}" y="${y}" font-size="12" font-weight="500" fill="${p.text}" ${NUM}><tspan fill="${accent}">${pct >= 0 ? '↑' : '↓'}</tspan> ${n}%</text>`,
    width,
  ]
}

function metricCard(kind: MetricKind, s: Summary, p: Palette, o: CardOptions, w: Record<string, string>): string {
  const [width, height] = [WIDTH, 124]
  const accent = p.accent[kind]
  const head: Head = { kind, title: { tokens: w.tokens!, cost: w.cost!, time: w.time!, sessions: w.sessions! }[kind], accent }
  if (!s.activity) return hidden(width, height, p, o, head, w)

  const days = dailySeries(s)
  const field: Field = ({ tokens: 'total_tokens', cost: 'cost_usd', time: 'wall_ms', sessions: 'sessions' } as const)[kind]
  const fmt = kind === 'cost' ? usd : kind === 'time' ? (h: number) => duration(h * HOUR) : compact
  // 时长按小时画：刻度取整到 1、2、5 小时，不是毫秒
  const scale = kind === 'time' ? 1 / HOUR : 1
  const total = days.reduce((n, d) => n + d[field], 0) * scale
  const active = days.filter(d => d.total_tokens > 0 || d.wall_ms > 0).length

  // 左边：大数和单位在同一个 <text> 里，单位紧跟着数字，不用量字宽
  const [num, unit] = split(fmt(total))
  let left = `<text x="${PAD}" y="80" font-size="38" font-weight="500" letter-spacing="-1" fill="${p.text}" ${NUM}>${esc(num)}`
    + (unit ? `<tspan dx="3" font-size="18" letter-spacing="0" fill="${p.text2}">${esc(unit)}</tspan>` : '')
    + `</text>`
  const prev = s.totals?.previous
  const before = prev ? { tokens: prev.total_tokens, cost: prev.cost_usd, time: prev.wall_ms / HOUR, sessions: prev.sessions }[kind] : 0
  let x = PAD
  if (before > 0) {
    const [svg, pw] = pill(x, 108, total, before, p, accent)
    left += svg
    x += pw + 10
  }
  const peakDay = days.reduce((a, d) => (d[field] > a[field] ? d : a), days[0] ?? emptyDay(''))
  const note = total <= 0
    ? w.none!
    : kind === 'tokens'
      ? w.peakOn!.replace('{v}', compact(peakDay.total_tokens)).replace('{d}', peakDay.date.slice(5))
      : kind === 'cost'
        ? w.perActive!.replace('{v}', usd(total / Math.max(1, active)))
        : kind === 'sessions'
          // 一个会话平均几轮、多少 tokens：会话多而短，还是少而长
          ? w.perSession!.replace('{t}', String(Math.round(days.reduce((n, d) => n + d.turns, 0) / total))).replace('{v}', compact(days.reduce((n, d) => n + d.total_tokens, 0) / total))
          : w.sessionsDays!.replace('{s}', compact(days.reduce((n, d) => n + d.sessions, 0))).replace('{d}', String(active))
  left += text(x, 108, note, `font-size="12" fill="${p.text3}" ${NUM}`)

  // 右边：默认每段的量，标出峰值；累计时最后一个点就是左边的大数，不标峰值、不画均值
  // 右侧刻度最宽是 $8.0K、400M 这种五个字，图的右端留出它和末端那个光圈的位置
  const plot: Plot = { x0: 302, x1: 442, top: 50, base: 92, axis: width - PAD }
  const { unit: by, rows } = bucketed(days)
  const ticks = rows.map(r => tick(r.date, by))
  const daily = o.mode !== 'cumulative'
  const perBucket = rows.map(r => r[field] * scale)
  const values = daily ? perBucket : running(perBucket)
  const chart = (o.chart ?? CHART_DEFAULT[kind]) === 'bar'
    ? barChart(values, ticks, plot, p, accent, fmt, w, daily)
    : lineChart(values, ticks, plot, p, accent, fmt, daily)
  return frame(width, height, p, o, head, rangeText(s.range.key, w), left + chart)
}

// ---------- 改动卡：新增和删除 ----------

/** 上下两组柱子：新增朝上、删除朝下，共用一个比例尺；0 线按两边的最大值分开高度，删得少时下半截就矮 */
function churnChart(up: number[], down: number[], ticks: string[], plot: Plot, p: Palette, fmt: (v: number) => string): string {
  const [maxUp, maxDown] = [Math.max(...up, 0), Math.max(...down, 0)]
  const span = plot.base - plot.top
  // 两边都至少留 8px，一边是 0 时也看得出是上下两半
  const zero = Math.round(Math.min(plot.base - 8, Math.max(plot.top + 8, plot.top + (span * maxUp) / Math.max(1, maxUp + maxDown))))
  const k = Math.min((zero - plot.top) / Math.max(1, maxUp), (plot.base - zero) / Math.max(1, maxDown))
  const n = up.length
  const band = (plot.x1 - plot.x0) / n
  const barW = Math.max(1, Math.min(14, band - 2))
  const bar = (i: number, v: number, sign: 1 | -1, fill: string) => {
    if (v <= 0) return ''
    const h = Math.max(1.5, v * k)
    const x = plot.x0 + i * band + (band - barW) / 2
    const r = Math.min(3, barW / 2, h)
    // 朝数据的一端圆角，贴 0 线的一端直的；上下之间留 1px 底色
    const y0 = zero - sign
    const tip = y0 - sign * h
    const d = `M${f1(x)} ${y0}V${f1(tip + sign * r)}a${f1(r)} ${f1(r)} 0 0 ${sign === 1 ? 1 : 0} ${f1(r)} ${f1(-sign * r)}h${f1(barW - 2 * r)}a${f1(r)} ${f1(r)} 0 0 ${sign === 1 ? 1 : 0} ${f1(r)} ${f1(sign * r)}V${y0}Z`
    return `<path class="bar" d="${d}" fill="${fill}"/>`
  }
  const dash = (y: number) => `<line x1="${plot.x0}" y1="${f1(y) + 0.5}" x2="${plot.x1}" y2="${f1(y) + 0.5}" stroke="${p.grid}" stroke-dasharray="2 4"/>`
  const label = (y: number, s: string) => text(plot.axis, y + 3.5, s, `font-size="10" fill="${p.text3}" text-anchor="end" ${NUM}`)
  const xs = [[plot.x0, ticks[0] ?? '', 'start'], [plot.x1, ticks.at(-1) ?? '', 'end']] as const
  return dash(plot.top) + dash(plot.base)
    + `<line x1="${plot.x0}" y1="${zero + 0.5}" x2="${plot.x1}" y2="${zero + 0.5}" stroke="${p.line}"/>`
    + (maxUp > 0 ? label(plot.top, `+${fmt(maxUp)}`) : '') + (maxDown > 0 ? label(plot.base, `−${fmt(maxDown)}`) : '')
    + up.map((v, i) => bar(i, v, 1, p.added)).join('') + down.map((v, i) => bar(i, v, -1, p.removed)).join('')
    + xs.map(([x, s, anchor]) => text(x, plot.base + 16, s, `font-size="10" fill="${p.text3}" text-anchor="${anchor}" ${NUM}`)).join('')
}

function churnCard(kind: 'lines' | 'chars', s: Summary, p: Palette, o: CardOptions, w: Record<string, string>): string {
  const [width, height] = [WIDTH, 124]
  const head: Head = { kind, title: w[kind]!, accent: p.added }
  if (!s.activity) return hidden(width, height, p, o, head, w)

  const [addKey, delKey] = kind === 'lines' ? (['lines_added', 'lines_removed'] as const) : (['chars_added', 'chars_removed'] as const)
  const days = dailySeries(s)
  const added = days.reduce((n, d) => n + d[addKey], 0)
  const removed = days.reduce((n, d) => n + d[delKey], 0)

  // 左边：新增是大数，删除跟在后面小一号；正负号用新增、删除的颜色，数字用文字色
  const [num, unit] = split(compact(added))
  const [dnum, dunit] = split(compact(removed))
  let left = `<text x="${PAD}" y="80" font-size="38" font-weight="500" letter-spacing="-1" fill="${p.text}" ${NUM}>`
    + `<tspan fill="${p.added}">+</tspan>${esc(num)}`
    + (unit ? `<tspan dx="3" font-size="18" letter-spacing="0" fill="${p.text2}">${esc(unit)}</tspan>` : '')
    + `<tspan dx="12" font-size="22" letter-spacing="0" fill="${p.removed}">−</tspan><tspan font-size="22" letter-spacing="0" fill="${p.text2}">${esc(dnum + dunit)}</tspan>`
    + `</text>`
  const prev = s.totals?.previous
  const before = prev ? prev[addKey] + prev[delKey] : 0
  let x = PAD
  if (before > 0) {
    const [svg, pw] = pill(x, 108, added + removed, before, p, p.added)
    left += svg
    x += pw + 10
  }
  const net = added - removed
  const edited = days.filter(d => d[addKey] + d[delKey] > 0).length
  const note = added + removed <= 0 ? w.none! : w.netDays!.replace('{n}', `${net < 0 ? '−' : '+'}${compact(Math.abs(net))}`).replace('{d}', String(edited))
  left += text(x, 108, note, `font-size="12" fill="${p.text3}" ${NUM}`)

  const plot: Plot = { x0: 302, x1: 442, top: 48, base: 92, axis: width - PAD }
  const { unit: by, rows } = bucketed(days)
  const pick = (k: typeof addKey | typeof delKey) => (o.mode === 'cumulative' ? running(rows.map(r => r[k])) : rows.map(r => r[k]))
  const chart = churnChart(pick(addKey), pick(delKey), rows.map(r => tick(r.date, by)), plot, p, compact)
  return frame(width, height, p, o, head, rangeText(s.range.key, w), left + chart)
}

// ---------- 用量概览：四个数 ----------

function summaryCard(s: Summary, p: Palette, o: CardOptions, w: Record<string, string>): string {
  const [width, height] = [WIDTH, 104]
  const head: Head = { kind: 'summary', title: w.overview!, accent: p.accent.blue }
  const t = s.totals
  if (!t) return hidden(width, height, p, o, head, w)
  const figures = [
    [w.tokens!, compact(t.total_tokens)],
    [w.cost!, usd(t.cost_usd)],
    [w.sessions!, compact(t.sessions)],
    [w.time!, duration(t.wall_ms)],
  ] as const
  const col = (width - PAD * 2) / figures.length
  const body = figures.map(([label, value], i) => {
    const x = PAD + i * col
    return text(x, 62, label, `font-size="11" fill="${p.text3}"`)
      + text(x, 88, value, `font-size="24" font-weight="500" letter-spacing="-0.5" fill="${p.text}" ${NUM}`)
  }).join('')
  return frame(width, height, p, o, head, rangeText(s.range.key, w), body)
}

// ---------- 模型占比：一条分段的条，加图例 ----------

function modelsCard(s: Summary, p: Palette, o: CardOptions, w: Record<string, string>): string {
  const width = WIDTH
  const head: Head = { kind: 'models', title: w.models!, accent: p.accent.models }
  if (!s.models) return hidden(width, 136, p, o, head, w)
  const total = s.models.reduce((n, m) => n + m.total_tokens, 0)
  const top = s.models.filter(m => m.total_tokens > 0).slice(0, p.series.length)
  const rest = total - top.reduce((n, m) => n + m.total_tokens, 0)
  const parts = [
    ...top.map((m, i) => ({ label: m.label, value: m.total_tokens, color: p.series[i]! })),
    ...(rest > 0 ? [{ label: w.other!, value: rest, color: p.other }] : []),
  ]
  const height = 76 + Math.max(parts.length, 1) * 20
  if (!parts.length) return frame(width, height, p, o, head, rangeText(s.range.key, w), text(PAD, 66, w.none!, `font-size="13" fill="${p.text3}"`))
  // 条：段与段之间 2px 底色；每段至少 2px 宽，不然小份额的看不见
  const [barX, barY, barW, barH, gap] = [PAD, 46, width - PAD * 2, 10, 2]
  const usable = barW - gap * (parts.length - 1)
  let x = barX
  const clip = `<clipPath id="bar"><rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="5"/></clipPath>`
  const widths = parts.map(part => Math.max(2, (part.value / total) * usable))
  const scale = usable / widths.reduce((a, b) => a + b, 0)
  const segments = parts.map((part, i) => {
    const segW = widths[i]! * scale
    const rect = `<rect x="${x.toFixed(2)}" y="${barY}" width="${segW.toFixed(2)}" height="${barH}" fill="${part.color}"/>`
    x += segW + gap
    return rect
  }).join('')
  const legend = parts.map((part, i) => {
    const y = 78 + i * 20
    const share = (part.value / total) * 100
    return `<rect x="${PAD}" y="${y - 9}" width="10" height="10" rx="3" fill="${part.color}"/>`
      + text(PAD + 18, y, part.label, `font-size="12" fill="${p.text}"`)
      + text(width - PAD, y, `${share < 10 ? share.toFixed(1) : Math.round(share)}%`, `font-size="12" fill="${p.text2}" text-anchor="end" ${NUM}`)
  }).join('')
  return frame(width, height, p, o, head, rangeText(s.range.key, w), clip + `<g clip-path="url(#bar)">${segments}</g>` + legend)
}

// ---------- 每日趋势：整张卡宽的柱状图 ----------

function trendCard(s: Summary, p: Palette, o: CardOptions, w: Record<string, string>): string {
  const [width, height] = [WIDTH, 132]
  const head: Head = { kind: 'trend', title: w.perDay!, accent: p.accent.blue }
  if (!s.activity) return hidden(width, height, p, o, head, w)
  const { unit, rows } = bucketed(dailySeries(s))
  head.title = unit === 'day' ? w.perDay! : unit === 'week' ? w.perWeek! : w.perMonth!
  const values = rows.map(r => r.total_tokens)
  if (Math.max(...values, 0) === 0) return frame(width, height, p, o, head, rangeText(s.range.key, w), text(PAD, 80, w.none!, `font-size="13" fill="${p.text3}"`))
  const plot: Plot = { x0: PAD, x1: width - PAD - 34, top: 56, base: 104, axis: width - PAD }
  return frame(width, height, p, o, head, rangeText(s.range.key, w), barChart(values, rows.map(r => tick(r.date, unit)), plot, p, p.accent.blue, compact, w))
}

// ---------- 日历热力图：一格一天 ----------
//
// 范围长短不同，画法不同，免得短的范围是一大张卡里几列小格子：
// - 6 周以内是月历：一行一周、一列一个星期几，左边是总量和活跃天数；
// - 18 周以内是竖着的周列（一列一周），格子按右半边的宽度放大，左边同样是总量；
// - 更长的是整张卡宽的年历，宽度跟着周数走，总量写在图例那一行。

/** 一天的格子，悬停时显示日期和用量 */
function dayCell(x: number, y: number, size: number, fill: string, d: DayRow): string {
  return `<rect x="${f1(x)}" y="${f1(y)}" width="${size}" height="${size}" rx="${size > 10 ? 3 : 2}" fill="${fill}"><title>${esc(`${d.date}  ${compact(d.total_tokens)}`)}</title></rect>`
}

/** 图例：少 → 多，右端对齐到 right */
function heatLegend(right: number, y: number, p: Palette, w: Record<string, string>): string {
  const swatches = [p.groove, ...p.ramp]
  const legendW = swatches.length * 12 - 2
  const lx = right - legendW - 6 - estimate(w.more!, 10)
  return text(lx - 6, y + 9, w.less!, `font-size="10" fill="${p.text3}" text-anchor="end"`)
    + swatches.map((c, i) => `<rect x="${f1(lx + i * 12)}" y="${y}" width="10" height="10" rx="2" fill="${c}"/>`).join('')
    + text(right, y + 9, w.more!, `font-size="10" fill="${p.text3}" text-anchor="end"`)
}

const WEEKDAYS: Record<Lang, string[]> = {
  'en': ['M', 'T', 'W', 'T', 'F', 'S', 'S'],
  'zh-CN': ['一', '二', '三', '四', '五', '六', '日'],
  'ja': ['月', '火', '水', '木', '金', '土', '日'],
}

function heatmapCard(s: Summary, p: Palette, o: CardOptions, w: Record<string, string>): string {
  const head: Head = { kind: 'heatmap', title: w.activity!, accent: p.accent.blue }
  if (!s.activity) return hidden(WIDTH, 124, p, o, head, w)
  const series = dailySeries(s).slice(-371)
  const range = rangeText(s.range.key, w)
  // 第一天是星期几（周一为 0）：前面空出来，让每一周是完整的一行（或一列）
  const firstWeekday = series.length ? (new Date(`${series[0]!.date}T00:00:00Z`).getUTCDay() + 6) % 7 : 0
  const weeks = Math.max(1, Math.ceil((series.length + firstWeekday) / 7))
  // 分档：有数据的日子按四分位落到 4 档，没数据的是底槽色。用分位而不是线性，免得一天的峰值把别的日子都压成最浅
  const values = series.map(d => d.total_tokens).filter(v => v > 0).sort((a, b) => a - b)
  const cut = (q: number) => values[Math.min(values.length - 1, Math.floor(q * values.length))] ?? 0
  const cuts = [cut(0.25), cut(0.5), cut(0.75)]
  const fill = (v: number) => (v <= 0 ? p.groove : p.ramp[cuts.filter(c => v > c).length]!)
  const total = series.reduce((n, d) => n + d.total_tokens, 0)

  if (weeks <= 18) {
    // 左边：总量、活跃天数和峰值那天，和指标卡同一个位置
    const width = WIDTH
    const right = width - PAD
    const [num, unit] = split(compact(total))
    const active = series.filter(d => d.total_tokens > 0).length
    const peak = series.reduce((a, d) => (d.total_tokens > a.total_tokens ? d : a), series[0]!)
    const note = total > 0 ? `${w.activeDays!.replace('{d}', String(active))} · ${w.peakOn!.replace('{v}', compact(peak.total_tokens)).replace('{d}', peak.date.slice(5))}` : w.none!
    let body = `<text x="${PAD}" y="80" font-size="38" font-weight="500" letter-spacing="-1" fill="${p.text}" ${NUM}>${esc(num)}`
      + (unit ? `<tspan dx="3" font-size="18" letter-spacing="0" fill="${p.text2}">${esc(unit)}</tspan>` : '')
      + `</text>`
      + text(PAD, 108, note, `font-size="12" fill="${p.text3}" ${NUM}`)
    let bottom: number
    if (weeks <= 6) {
      // 月历：七列是星期几，上面一行写着星期几
      const [cell, gap] = [16, 3]
      const x0 = right - (7 * (cell + gap) - gap)
      const y0 = 56
      body += WEEKDAYS[o.lang].map((d, i) => text(x0 + i * (cell + gap) + cell / 2, y0 - 8, d, `font-size="10" fill="${p.text3}" text-anchor="middle"`)).join('')
      body += series.map((d, i) => {
        const slot = i + firstWeekday
        return dayCell(x0 + (slot % 7) * (cell + gap), y0 + Math.floor(slot / 7) * (cell + gap), cell, fill(d.total_tokens), d)
      }).join('')
      bottom = y0 + weeks * (cell + gap) - gap
    } else {
      // 竖着的周列：格子按右半边的宽度放大，最大 12px
      const pitch = Math.min(15, Math.floor(180 / weeks))
      const cell = pitch - (pitch >= 12 ? 3 : 2)
      const x0 = right - (weeks * pitch - (pitch - cell))
      const y0 = 46
      body += series.map((d, i) => {
        const slot = i + firstWeekday
        return dayCell(x0 + Math.floor(slot / 7) * pitch, y0 + (slot % 7) * pitch, cell, fill(d.total_tokens), d)
      }).join('')
      bottom = y0 + 7 * pitch - (pitch - cell)
    }
    const legendY = Math.max(bottom + 10, 98)
    body += heatLegend(right, legendY, p, w)
    return frame(width, Math.max(124, legendY + 10 + 16), p, o, head, range, body)
  }

  // 年历：一列一周，宽度跟着周数走，最窄到头部那行、图例那行放得下为止
  const [cell, gap] = [10, 2]
  const sumText = w.tokensTotal!.replace('{v}', compact(total))
  const gridW = weeks * (cell + gap) - gap
  const width = Math.max(
    PAD * 2 + gridW,
    PAD + 23 + estimate(head.title, 13) + 24 + estimate(`${whoOf(o)} · ${range}`, 11) + PAD,
    PAD + estimate(sumText, 12) + 20 + estimate(w.less!, 10) + 6 + 70 + 6 + estimate(w.more!, 10) + PAD,
  )
  const [x0, y0] = [Math.round(Math.max(PAD, (width - gridW) / 2)), TOP]
  const cells = series.map((d, i) => {
    const slot = i + firstWeekday
    return dayCell(x0 + Math.floor(slot / 7) * (cell + gap), y0 + (slot % 7) * (cell + gap), cell, fill(d.total_tokens), d)
  }).join('')
  const legendY = y0 + 7 * (cell + gap) + 10
  const sum = text(PAD, legendY + 9, sumText, `font-size="12" fill="${p.text2}" ${NUM}`)
  return frame(width, legendY + 10 + 16, p, o, head, range, cells + heatLegend(width - PAD, legendY, p, w) + sum)
}

/** summary 是已经按访问者裁剪过的；null 表示没有这个用户 */
export function card(kind: CardKind, summary: Summary | null, o: CardOptions): string {
  const p = PALETTE[o.theme]
  const w = WORDS[o.lang]
  if (!summary) {
    const title = { tokens: w.tokens, cost: w.cost, time: w.time, sessions: w.sessions, lines: w.lines, chars: w.chars, summary: w.overview, models: w.models, trend: w.perDay, heatmap: w.activity }[kind]!
    const height = { tokens: 124, cost: 124, time: 124, sessions: 124, lines: 124, chars: 124, summary: 104, models: 136, trend: 132, heatmap: 124 }[kind]
    return hidden(WIDTH, height, p, o, { kind, title, accent: p.text3 }, w)
  }
  if (kind === 'tokens' || kind === 'cost' || kind === 'time' || kind === 'sessions') return metricCard(kind, summary, p, o, w)
  if (kind === 'lines' || kind === 'chars') return churnCard(kind, summary, p, o, w)
  if (kind === 'summary') return summaryCard(summary, p, o, w)
  if (kind === 'models') return modelsCard(summary, p, o, w)
  if (kind === 'trend') return trendCard(summary, p, o, w)
  return heatmapCard(summary, p, o, w)
}
