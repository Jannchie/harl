// 几种版式的分享图共用的内容：放哪些数、星图、图例、页脚
import { t } from '../i18n'
import type { CardOptions, YearReport } from './yearTypes'
import { fmtBig, fmtInt, fmtMoney, fmtMonthDay, fmtShare, monthNames } from './format'
import { modelLabel, priceCard } from './pricing'
import { providerName, providerTone } from './providers'
import { CARD_COLORS, type Pen } from './yearCardPen'
import { galaxyRadii, paintGalaxy } from './yearGalaxy'

const REPO = 'github.com/Jannchie/harl'

export interface Stat {
  value: string
  label: string
}

/** 能放进图里的数，按重要性排；是 0 的不放 */
export function statsOf(r: YearReport, o: CardOptions): Stat[] {
  const s = r.totals
  const out: Stat[] = []
  const add = (n: number, value: string, label: string) => {
    if (Number.isFinite(n) && n > 0) out.push({ value, label })
  }
  add(s.sessions, fmtInt(s.sessions), t('yearCard.stat.sessions'))
  add(s.activeDays, fmtInt(s.activeDays), t('yearCard.stat.activeDays'))
  // 只有一天算不上连续
  const streak = r.streak.longest?.days ?? 0
  add(streak - 1, fmtInt(streak), t('yearCard.stat.streak'))
  // 有一部分 tokens 查不到价格时，这个数只是下限
  const floor = s.unpricedTokens > s.tokens * 0.01 ? '≥ ' : ''
  if (o.showCost) add(s.cost_usd, `${floor}${fmtMoney(s.cost_usd)}`, t('yearCard.stat.cost'))
  add(s.toolCalls, fmtBig(s.toolCalls), t('yearCard.stat.toolCalls'))
  const hours = Math.round(s.active_ms / 3_600_000)
  add(hours, fmtInt(hours), t('yearCard.stat.hours'))
  return out
}

/** 各家公开模型的 id 都是这个样子；带路径、冒号、组织名的是自己部署或微调的 */
const PUBLIC_MODEL = /^(claude|gpt|codex|chatgpt|o\d|gemini|gemma|deepseek|qwen|qwq|kimi|glm|grok|llama|mistral|devstral|codestral|minimax)[\w.-]*$/i

/** 图片是要发出去的：价格目录不认识、也不像公开模型的 id 可能带着公司名或本机路径，不照抄 */
export function cardModel(id: string): string {
  return priceCard(id) || PUBLIC_MODEL.test(id) ? modelLabel(id) : t('yearCard.otherModel')
}

export interface Scene {
  p: Pen
  r: YearReport
  o: CardOptions
  stats: Stat[]
  /** 图里最小的字号 */
  small: number
}

/** 星图连同圆心里的数，画在 w × h 的框里 */
export function drawGalaxy({ p, r, small: least }: Scene, x: number, y: number, w: number, h: number) {
  const labels = { months: monthNames('short'), color: p.c.fg2, family: p.family, size: least }
  const { outer, inner, core } = galaxyRadii(p.g, Math.min(w, h), labels)
  const cx = x + w / 2
  const cy = y + h / 2
  const colors = CARD_COLORS.dark
  paintGalaxy(p.g, r.stars, { cx, cy, outer, inner, colors, startHour: r.rhythm.quietUntil, labels })
  if (!r.totals.tokens) return
  // 圆里越靠下弦越短，每行按自己那一行底边的弦长收
  const chord = (bottom: number) => 2 * Math.sqrt(Math.max(0, (core - 4) ** 2 - (bottom - cy) ** 2))
  const big = { size: Math.round(core * 0.62), min: 32, weight: 600, align: 'center', color: colors.fg } as const
  const value = fmtBig(r.totals.tokens)
  const room = core * 2 - 16
  const cap = p.cap(p.fit(value, room, big), 600)
  const small = Math.max(least, Math.round(core * 0.17))
  const step = Math.round(small * 1.5)
  const top = cy - (cap + step) / 2
  p.text(value, cx, top + cap, room, big)
  p.text(t('yearCard.tokens'), cx, top + cap + step, chord(top + cap + step), { size: small, min: least, align: 'center', color: colors.fg })
}

export const throughText = (r: YearReport) => t('yearCard.through', { date: fmtMonthDay(r.through, { month: 'short' }) })

export interface LegendItem {
  text: string
  color: string
}
export const legendRow = (small: number) => Math.round(small * 1.45)
const LEGEND_GAP = 28
const legendWidth = (p: Pen, i: LegendItem, small: number) => small + 4 + p.width(i.text, small)
const rowWidth = (p: Pen, row: LegendItem[], small: number) => row.reduce((a, i) => a + legendWidth(p, i, small) + LEGEND_GAP, -LEGEND_GAP)

/** 颜色对应哪个 harness。一行放不下先去掉占比（keepShare 时留着），再折成几行；图上有的颜色这里一定都有 */
export function legendRows({ p, r, small }: Scene, w: number, keepShare = false): LegendItem[][] {
  const items = (pct: boolean) => r.providers.map((v) => ({ text: providerName(v.name) + (pct && v.value ? ` ${fmtShare(v.share)}` : ''), color: CARD_COLORS.dark.tone[providerTone(v.name)] }))
  const full = items(r.providers.length > 1)
  if (rowWidth(p, full, small) <= w) return full.length ? [full] : []
  const rows: LegendItem[][] = [[]]
  for (const i of keepShare ? full : items(false)) {
    const row = rows[rows.length - 1]!
    if (row.length && rowWidth(p, [...row, i], small) > w) rows.push([i])
    else row.push(i)
  }
  return rows
}

/** y 是最后一行的基线 */
export function drawLegend({ p, small }: Scene, rows: LegendItem[][], x: number, y: number, w: number, align: 'left' | 'center') {
  rows.forEach((row, k) => {
    const by = y - (rows.length - 1 - k) * legendRow(small)
    let at = align === 'center' ? x + Math.max(0, w - rowWidth(p, row, small)) / 2 : x
    for (const i of row) {
      p.rect(i.color, at, by - small + 6, small - 6, small - 6)
      p.text(i.text, at + small + 4, by, w - small - 4, { size: small, color: p.c.fg2 })
      at += legendWidth(p, i, small) + LEGEND_GAP
    }
  })
}

export function drawMark({ p, small }: Scene, x: number, y: number, right: number | null) {
  const w = p.text('harl', x, y, 200, { size: 30, weight: 600 })
  if (right === null) p.text(REPO, x + w + 20, y, 340, { size: small, color: p.c.fg2 })
  else p.text(REPO, right, y, 500, { size: small, color: p.c.fg2, align: 'right' })
}

/** 把一行平均分成 n 栏 */
export const columns = (x: number, w: number, n: number, gap: number) => {
  const cw = (w - gap * (n - 1)) / n
  return Array.from({ length: n }, (_, i) => ({ x: x + i * (cw + gap), w: cw }))
}
