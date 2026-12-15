// 徽章和卡片的地址怎么拼。指标、卡片种类和各自要哪个面，和服务端是同一套（cloud/src/read/badge.ts、card.ts）。
import type { HeatScale } from 'harl-ui/heat-scale'
import type { Facet } from './api'

export const METRICS = ['tokens', 'cost', 'sessions', 'hours', 'model'] as const
export type Metric = (typeof METRICS)[number]
export const METRIC_FACET: Record<Metric, Facet> = { tokens: 'totals', cost: 'totals', sessions: 'totals', hours: 'totals', model: 'models' }

export const CARDS = ['tokens', 'cost', 'time', 'sessions', 'lines', 'chars', 'summary', 'models', 'trend', 'heatmap'] as const
export type CardKind = (typeof CARDS)[number]
/** 卡片靠哪个面画出来，可见性的提示看它。tokens / cost / time / sessions / lines / chars 另外用合计面算涨跌，合计不会比活动面更严 */
export const CARD_FACET: Record<CardKind, Facet> = { tokens: 'activity', cost: 'activity', time: 'activity', sessions: 'activity', lines: 'activity', chars: 'activity', summary: 'totals', models: 'models', trend: 'activity', heatmap: 'activity' }
/** 没指定范围时服务端用的：热力图看一年，其余 30 天 */
export const CARD_RANGE: Record<CardKind, string> = { tokens: '30d', cost: '30d', time: '30d', sessions: '30d', lines: '30d', chars: '30d', summary: '30d', models: '30d', trend: '30d', heatmap: '365d' }

/** 指标卡的图：折线或柱子；没指定时各自的默认（和服务端 card.ts 的 CHART_DEFAULT 一致） */
export const CHARTS = ['line', 'bar'] as const
export type Chart = (typeof CHARTS)[number]
export const CHART_DEFAULT: Partial<Record<CardKind, Chart>> = { tokens: 'line', cost: 'line', time: 'bar', sessions: 'bar' }
/** 每段的量还是累计：指标卡和改动卡认 */
export const MODES = ['daily', 'cumulative'] as const
export type Mode = (typeof MODES)[number]
export const HAS_MODE: readonly CardKind[] = ['tokens', 'cost', 'time', 'sessions', 'lines', 'chars']

/** 画徽章的服务认的几种样式 */
export const BADGE_STYLES = ['flat', 'flat-square', 'plastic', 'for-the-badge', 'social'] as const
export type BadgeStyle = (typeof BADGE_STYLES)[number]

export interface EmbedOptions {
  username: string
  range: string
  /** 这个面是"凭链接"时带上只读 key */
  key: string | null
  /** 只算一个项目；null 是整个账号 */
  project: string | null
  /** 徽章 */
  style: BadgeStyle
  /** 卡片 */
  theme: 'dark' | 'light'
  chart: Chart
  mode: Mode
  /** 日历的深浅按什么算 */
  scale: HeatScale
  /** 图里文字的语言，徽章和卡片都认 */
  lang: string
  tz: number
}

/** 和默认值相同的参数不写进地址：地址短，以后改默认值也跟着走 */
function query(pairs: [string, string | null, string?][]): string {
  const q = new URLSearchParams()
  for (const [k, v, fallback] of pairs) if (v != null && v !== fallback) q.set(k, v)
  const s = q.toString()
  return s ? `?${s}` : ''
}

export function badgeUrl(metric: Metric, o: EmbedOptions): string {
  return `${location.origin}/badge/${o.username}/${metric}.svg${query([['project', o.project], ['range', o.range, '30d'], ['key', o.key], ['lang', o.lang, 'en'], ['style', o.style, 'flat']])}`
}

export function cardUrl(kind: CardKind, o: EmbedOptions): string {
  // 卡片按天分桶，时区要对；徽章只有合计，用不着
  const needsTz = CARD_FACET[kind] === 'activity'
  return `${location.origin}/card/${o.username}/${kind}.svg${query([
    ['project', o.project],
    ['range', o.range, CARD_RANGE[kind]],
    ['key', o.key],
    ['theme', o.theme, 'dark'],
    ['chart', CHART_DEFAULT[kind] ? o.chart : null, CHART_DEFAULT[kind]],
    ['mode', HAS_MODE.includes(kind) ? o.mode : null, 'daily'],
    ['scale', kind === 'heatmap' ? o.scale : null, 'quantile'],
    ['lang', o.lang, 'en'],
    ['tz', needsTz ? String(o.tz) : null, '0'],
  ])}`
}

export function markdown(url: string, alt: string, link: string): string {
  return `[![${alt}](${url})](${link})`
}

export function html(url: string, alt: string, link: string): string {
  const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
  return `<a href="${esc(link)}"><img src="${esc(url)}" alt="${esc(alt)}"></a>`
}
