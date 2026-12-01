// 卡片：自己画的 SVG，给 README 和个人页面用。徽章只能放一个标签一个值，这里是放得下图的那几种：
// 用量概览、模型占比、每日趋势、日历热力图。
//
// 图的规矩（dataviz）：文字用文字色，不用系列色；两个以上的系列一定有图例；相邻的色块之间留 2px 的底色；
// 柱子朝数据的一端是 4px 圆角；量的大小用同一个色相由浅到深。分类色和它在两种底色上的可辨度是用校验脚本跑过的。
// 嵌在别人页面里的图没法量字宽，所以排版只用"左对齐"和"右对齐到一条线"，不做依赖字宽的布局。

import { compact, duration, esc, usd } from './format.ts'
import type { Summary } from './summary.ts'
import type { Facet } from './visibility.ts'

export const CARDS = ['summary', 'models', 'trend', 'heatmap'] as const
export type CardKind = (typeof CARDS)[number]

/** 每种卡片要哪个面 */
export const CARD_FACET: Record<CardKind, Facet> = { summary: 'totals', models: 'models', trend: 'activity', heatmap: 'activity' }
/** 没指定范围时：热力图看一年，其余看 30 天 */
export const CARD_RANGE: Record<CardKind, string> = { summary: '30d', models: '30d', trend: '30d', heatmap: '365d' }

export const THEMES = ['dark', 'light'] as const
export type Theme = (typeof THEMES)[number]
export const LANGS = ['en', 'zh-CN', 'ja'] as const
export type Lang = (typeof LANGS)[number]

interface Palette {
  bg: string
  line: string
  text: string
  text2: string
  text3: string
  groove: string
  /** 分类色，按这个顺序发，不循环：第 6 个起并进"其他" */
  series: string[]
  other: string
  /** 同一个色相由浅到深（深色主题是由暗到亮），4 档 */
  ramp: string[]
}

const PALETTE: Record<Theme, Palette> = {
  dark: {
    bg: '#1d1d20',
    line: '#2a2a2f',
    text: '#ededf0',
    text2: '#a1a1aa',
    text3: '#7c7c86',
    groove: '#2d2d32',
    series: ['#4f8fe6', '#ae4e22', '#1cab93', '#bb8b1c', '#cf6f96'],
    other: '#6b6b70',
    ramp: ['#184f95', '#256abf', '#3987e5', '#9ec5f4'],
  },
  light: {
    bg: '#ffffff',
    line: '#e5e5e5',
    text: '#171717',
    text2: '#52525b',
    text3: '#71717a',
    groove: '#ececec',
    series: ['#2a78d6', '#c45920', '#12a594', '#d6960a', '#d9709a'],
    other: '#8f8f94',
    ramp: ['#9ec5f4', '#6da7ec', '#3987e5', '#184f95'],
  },
}

const WORDS: Record<Lang, Record<string, string>> = {
  'en': { tokens: 'Tokens', cost: 'Est. cost', sessions: 'Sessions', time: 'Agent time', models: 'Models', perDay: 'Tokens per day', perWeek: 'Tokens per week', other: 'Other', private: 'private', all: 'all time', days: 'last {n} days', less: 'less', more: 'more', peak: 'peak {n}', none: 'no data' },
  'zh-CN': { tokens: 'Tokens', cost: '等价费用', sessions: '会话', time: 'Agent 时长', models: '模型', perDay: '每日 tokens', perWeek: '每周 tokens', other: '其他', private: '未公开', all: '全部', days: '最近 {n} 天', less: '少', more: '多', peak: '峰值 {n}', none: '没有数据' },
  'ja': { tokens: 'トークン', cost: '相当費用', sessions: 'セッション', time: 'Agent 時間', models: 'モデル', perDay: '日別トークン', perWeek: '週別トークン', other: 'その他', private: '非公開', all: '全期間', days: '直近 {n} 日', less: '少', more: '多', peak: 'ピーク {n}', none: 'データなし' },
}

export interface CardOptions {
  username: string
  /** 只算了一个项目时它的名字，写在页脚里 */
  project?: string | null
  theme: Theme
  lang: Lang
}

const FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans', 'Microsoft YaHei', 'Noto Sans', sans-serif`
const PAD = 20

/** 范围的写法：最近 N 天 / 全部 / 原样（2026-11、2026-W48） */
function rangeText(key: string, w: Record<string, string>): string {
  const days = /^(\d+)d$/.exec(key)
  if (days) return w.days!.replace('{n}', days[1]!)
  return key === 'all' ? w.all! : key
}

/** 卡片的外框和页脚（谁的、什么范围）。body 画在 (PAD, PAD) 到 (width - PAD, height - 34) 之间 */
function frame(width: number, height: number, p: Palette, o: CardOptions, range: string, body: string): string {
  const caption = ['harl', `@${o.username}`, ...(o.project ? [o.project] : []), range].join(' · ')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(caption)}" font-family="${FONT}">`
    + `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="${p.bg}" stroke="${p.line}"/>`
    + body
    + `<text x="${PAD}" y="${height - 14}" font-size="11" fill="${p.text3}">${esc(caption)}</text>`
    + `</svg>`
}

function text(x: number, y: number, s: string, attrs: string): string {
  return `<text x="${x}" y="${y}" ${attrs}>${esc(s)}</text>`
}

/** 看不到（或没有这个用户）时的卡片：尺寸和正常的一样，嵌它的页面不会跳 */
function hidden(width: number, height: number, p: Palette, o: CardOptions, w: Record<string, string>): string {
  const body = text(width / 2, height / 2 - 4, w.private!, `font-size="13" fill="${p.text3}" text-anchor="middle"`)
  return frame(width, height, p, o, '—', body)
}

// ---------- 用量概览：四个数 ----------

function summaryCard(s: Summary, p: Palette, o: CardOptions, w: Record<string, string>): string {
  const [width, height] = [440, 118]
  const t = s.totals
  if (!t) return hidden(width, height, p, o, w)
  const figures = [
    [w.tokens!, compact(t.total_tokens)],
    [w.cost!, usd(t.cost_usd)],
    [w.sessions!, compact(t.sessions)],
    [w.time!, duration(t.wall_ms)],
  ] as const
  const col = (width - PAD * 2) / figures.length
  const body = figures.map(([label, value], i) => {
    const x = PAD + i * col
    return text(x, 36, label, `font-size="11" font-weight="500" fill="${p.text3}"`)
      + text(x, 64, value, `font-size="22" font-weight="600" fill="${p.text}" style="font-variant-numeric: tabular-nums"`)
  }).join('')
  return frame(width, height, p, o, rangeText(s.range.key, w), body)
}

// ---------- 模型占比：一条分段的条，加图例 ----------

function modelsCard(s: Summary, p: Palette, o: CardOptions, w: Record<string, string>): string {
  const width = 440
  if (!s.models) return hidden(width, 150, p, o, w)
  const total = s.models.reduce((n, m) => n + m.total_tokens, 0)
  const top = s.models.filter(m => m.total_tokens > 0).slice(0, p.series.length)
  const rest = total - top.reduce((n, m) => n + m.total_tokens, 0)
  const parts = [
    ...top.map((m, i) => ({ label: m.label, value: m.total_tokens, color: p.series[i]! })),
    ...(rest > 0 ? [{ label: w.other!, value: rest, color: p.other }] : []),
  ]
  const height = 78 + Math.max(parts.length, 1) * 20 + 30
  if (!parts.length) {
    const none = text(PAD, 34, w.models!, `font-size="12" font-weight="500" fill="${p.text2}"`) + text(PAD, 66, w.none!, `font-size="12" fill="${p.text3}"`)
    return frame(width, height, p, o, rangeText(s.range.key, w), none)
  }
  // 条：段与段之间 2px 底色；每段至少 2px 宽，不然小份额的看不见
  const [barX, barY, barW, barH, gap] = [PAD, 46, width - PAD * 2, 12, 2]
  const usable = barW - gap * (parts.length - 1)
  let x = barX
  const clip = `<clipPath id="bar"><rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="4"/></clipPath>`
  const widths = parts.map(part => Math.max(2, (part.value / total) * usable))
  const scale = usable / widths.reduce((a, b) => a + b, 0)
  const segments = parts.map((part, i) => {
    const segW = widths[i]! * scale
    const rect = `<rect x="${x.toFixed(2)}" y="${barY}" width="${segW.toFixed(2)}" height="${barH}" fill="${part.color}"/>`
    x += segW + gap
    return rect
  }).join('')
  const legend = parts.map((part, i) => {
    const y = 82 + i * 20
    const share = (part.value / total) * 100
    return `<rect x="${PAD}" y="${y - 9}" width="10" height="10" rx="2" fill="${part.color}"/>`
      + text(PAD + 18, y, part.label, `font-size="12" fill="${p.text}"`)
      + text(width - PAD, y, `${share < 10 ? share.toFixed(1) : Math.round(share)}%`, `font-size="12" fill="${p.text2}" text-anchor="end" style="font-variant-numeric: tabular-nums"`)
  }).join('')
  const body = text(PAD, 34, w.models!, `font-size="12" font-weight="500" fill="${p.text2}"`) + clip + `<g clip-path="url(#bar)">${segments}</g>` + legend
  return frame(width, height, p, o, rangeText(s.range.key, w), body)
}

// ---------- 每日趋势：柱状。一个系列，不要图例，标题说画的是什么 ----------

/** 范围里的每个本地日（没数据的补 0），按日期升序 */
function dailySeries(s: Summary): { date: string, value: number }[] {
  const have = new Map(s.activity!.daily.map(d => [d.date, d.total_tokens]))
  const day = 86_400
  const tz = s.range.tz * 60
  // all 的 from 是 0：从第一天有数据的那天画起
  const first = s.range.from > 0 ? Math.floor((s.range.from + tz) / day) : Math.floor(Date.parse(`${s.activity!.daily[0]?.date ?? '1970-01-01'}T00:00:00Z`) / 1000 / day)
  const last = Math.floor((s.range.to - 1 + tz) / day)
  const out = []
  for (let d = first; d <= last && out.length < 3700; d++) {
    const date = new Date(d * day * 1000).toISOString().slice(0, 10)
    out.push({ date, value: have.get(date) ?? 0 })
  }
  return out
}

function trendCard(s: Summary, p: Palette, o: CardOptions, w: Record<string, string>): string {
  const [width, height] = [440, 170]
  if (!s.activity) return hidden(width, height, p, o, w)
  let series = dailySeries(s)
  // 柱子太多就按周合并：一根柱子细到看不清就不是图了
  const weekly = series.length > 62
  if (weekly) {
    const weeks: { date: string, value: number }[] = []
    for (let i = 0; i < series.length; i += 7) weeks.push({ date: series[i]!.date, value: series.slice(i, i + 7).reduce((n, d) => n + d.value, 0) })
    series = weeks
  }
  const max = Math.max(...series.map(d => d.value), 0)
  const title = text(PAD, 34, weekly ? w.perWeek! : w.perDay!, `font-size="12" font-weight="500" fill="${p.text2}"`)
  if (max === 0) return frame(width, height, p, o, rangeText(s.range.key, w), title + text(PAD, 80, w.none!, `font-size="12" fill="${p.text3}"`))

  const [x0, x1, top, base] = [PAD, width - PAD, 48, 118]
  const band = (x1 - x0) / series.length
  // 柱宽封顶 24px，窄到相邻的要贴上时至少留 2px 底色
  const barW = Math.max(1, Math.min(24, band - 2))
  const bars = series.map((d, i) => {
    if (d.value <= 0) return ''
    const h = Math.max(2, (d.value / max) * (base - top))
    const x = x0 + i * band + (band - barW) / 2
    const r = Math.min(4, barW / 2, h)
    // 上端圆角，贴基线的一端是直的
    return `<path d="M${x.toFixed(2)} ${base}V${(base - h + r).toFixed(2)}a${r} ${r} 0 0 1 ${r} -${r}h${(barW - 2 * r).toFixed(2)}a${r} ${r} 0 0 1 ${r} ${r}V${base}Z" fill="${p.series[0]}"/>`
  }).join('')
  const axis = `<line x1="${x0}" y1="${base + 0.5}" x2="${x1}" y2="${base + 0.5}" stroke="${p.line}"/>`
  const labels = text(x0, base + 15, series[0]!.date.slice(5), `font-size="10" fill="${p.text3}"`)
    + text(x1, base + 15, series.at(-1)!.date.slice(5), `font-size="10" fill="${p.text3}" text-anchor="end"`)
    + text(x1, 34, w.peak!.replace('{n}', compact(max)), `font-size="11" fill="${p.text3}" text-anchor="end" style="font-variant-numeric: tabular-nums"`)
  return frame(width, height, p, o, rangeText(s.range.key, w), title + bars + axis + labels)
}

// ---------- 日历热力图：一列一周，一格一天 ----------

function heatmapCard(s: Summary, p: Palette, o: CardOptions, w: Record<string, string>): string {
  if (!s.activity) return hidden(440, 150, p, o, w)
  const series = dailySeries(s).slice(-371)
  const [cell, gap] = [10, 2]
  // 第一天是星期几（周一为 0）：前面空出来，让每一列是完整的一周
  const firstWeekday = series.length ? (new Date(`${series[0]!.date}T00:00:00Z`).getUTCDay() + 6) % 7 : 0
  const weeks = Math.max(1, Math.ceil((series.length + firstWeekday) / 7))
  const width = Math.max(440, PAD * 2 + weeks * (cell + gap) - gap)
  const height = 48 + 7 * (cell + gap) + 44
  // 分档：有数据的日子按四分位落到 4 档，没数据的是底槽色。用分位而不是线性，免得一天的峰值把别的日子都压成最浅
  const values = series.map(d => d.value).filter(v => v > 0).sort((a, b) => a - b)
  const cut = (q: number) => values[Math.min(values.length - 1, Math.floor(q * values.length))] ?? 0
  const cuts = [cut(0.25), cut(0.5), cut(0.75)]
  const level = (v: number) => v <= 0 ? -1 : cuts.filter(c => v > c).length
  const [x0, y0] = [PAD, 48]
  const cells = series.map((d, i) => {
    const slot = i + firstWeekday
    const [col, row] = [Math.floor(slot / 7), slot % 7]
    const l = level(d.value)
    const fill = l < 0 ? p.groove : p.ramp[l]!
    return `<rect x="${x0 + col * (cell + gap)}" y="${y0 + row * (cell + gap)}" width="${cell}" height="${cell}" rx="2" fill="${fill}"><title>${esc(`${d.date}  ${compact(d.value)}`)}</title></rect>`
  }).join('')
  // 图例：少 → 多，右对齐
  const legendY = y0 + 7 * (cell + gap) + 6
  const swatches = [p.groove, ...p.ramp]
  const legendW = swatches.length * (cell + gap) - gap
  const lx = width - PAD - legendW - 28
  const legend = text(lx - 6, legendY + 9, w.less!, `font-size="10" fill="${p.text3}" text-anchor="end"`)
    + swatches.map((c, i) => `<rect x="${lx + i * (cell + gap)}" y="${legendY}" width="${cell}" height="${cell}" rx="2" fill="${c}"/>`).join('')
    + text(lx + legendW + 6, legendY + 9, w.more!, `font-size="10" fill="${p.text3}"`)
  const total = series.reduce((n, d) => n + d.value, 0)
  const title = text(PAD, 34, w.perDay!, `font-size="12" font-weight="500" fill="${p.text2}"`)
    + text(width - PAD, 34, compact(total), `font-size="12" fill="${p.text2}" text-anchor="end" style="font-variant-numeric: tabular-nums"`)
  return frame(width, height, p, o, rangeText(s.range.key, w), title + cells + legend)
}

/** summary 是已经按访问者裁剪过的；null 表示没有这个用户 */
export function card(kind: CardKind, summary: Summary | null, o: CardOptions): string {
  const p = PALETTE[o.theme]
  const w = WORDS[o.lang]
  if (!summary) return hidden(440, kind === 'summary' ? 118 : 150, p, o, w)
  if (kind === 'summary') return summaryCard(summary, p, o, w)
  if (kind === 'models') return modelsCard(summary, p, o, w)
  if (kind === 'trend') return trendCard(summary, p, o, w)
  return heatmapCard(summary, p, o, w)
}
