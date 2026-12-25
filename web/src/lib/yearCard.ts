// 年度报告的分享图：直接用 Canvas 2D 画，不截 DOM。竖版 1080×1440、横版 1200×630，深浅两套，文字跟界面语言走。
// 版面是自下而上算的：页脚、榜单、趣味换算先占掉各自要的高度，剩下的全给年轮；数据少了就少一块，不留空位。
// 所有文字都经过 Pen：先量宽，放不下先缩字号，再截断。
import { locale, t } from '../i18n'
import type { CardOptions, RingBar, YearReport } from './yearTypes'
import { fmtBig, fmtInt, fmtMoney, fmtShare, monthNames, pad } from './format'
import { modelLabel, priceCard } from './pricing'
import { providerName, providerTone, type ProviderTone } from './providers'
import { yearRing } from './yearReport'
import { factText, personaText } from './yearText'

export const CARD_SIZE: Record<CardOptions['format'], { w: number; h: number }> = {
  portrait: { w: 1080, h: 1440 },
  landscape: { w: 1200, h: 630 },
}

export interface CardColors {
  bg: string
  fg: string
  fg2: string
  line: string
  /** 没有活动的日子 */
  idle: string
  /** 还没到的日子 */
  ahead: string
  tone: Record<ProviderTone, string>
}

/** 图片的配色可以和页面不同，读不了 CSS 变量，所以把两套 token 的值抄在这里：
 * 底色 --surface、文字 --text / --text-2、线 --line-2；harness 的颜色对应 providers.ts 的 ProviderTone */
export const CARD_COLORS: Record<CardOptions['scheme'], CardColors> = {
  dark: {
    bg: '#1d1d20',
    fg: '#ededf0',
    fg2: '#a1a1aa',
    line: '#38383f',
    idle: '#5a5a63',
    ahead: '#38383f',
    tone: { tool: '#e0a93b', accent: '#6aa6f8', user: '#9288d0', ok: '#4cc38a', other: '#6b6b70' },
  },
  light: {
    bg: '#ffffff',
    fg: '#18181b',
    fg2: '#4b4b54',
    line: '#d0d0d6',
    idle: '#a9a9b2',
    ahead: '#d0d0d6',
    tone: { tool: '#b06a08', accent: '#1d4ed8', user: '#6f63b8', ok: '#15803d', other: '#8f8f94' },
  },
}

// ---- 年轮 ----

/** 月份写在圈内，像表盘：放圈外要给最长的线让位，短线那边就离得很远，年轮也被挤小 */
export interface RingMonths {
  /** 十二个月的名字 */
  names: string[]
  font: string
  size: number
}

/** 线的根部到月份的距离；中间还要放得下选中那天的刻度 */
const RING_GAP = 14

export interface RingPaint {
  cx: number
  cy: number
  /** 最长的那根线够到的半径 */
  outer: number
  /** 线从哪个半径长出来；圆心里面留给数字 */
  inner: number
  colors: CardColors
  /** 这天之后的日子画得更淡 */
  through: string
  /** 不给就不标 */
  months?: RingMonths
  /** 正在看的那天：其余的退后 */
  active?: string | null
}

/** 画一圈。只画线和月份，圆心里的字由调用方放（页面上是 DOM，图片上是画出来的） */
export function paintYearRing(g: CanvasRenderingContext2D, bars: RingBar[], o: RingPaint) {
  if (!bars.length) return
  const pitch = (Math.PI * 2) / bars.length
  // 线是窄楔形：外圈比内圈宽，长的日子看着更重，缩成手机大小也不会断成虚线
  const half = (pitch * 0.8) / 2
  const depth = o.outer - o.inner
  const stub = Math.max(2, depth * 0.028)
  const at = (r: number, a: number): [number, number] => [o.cx + Math.sin(a) * r, o.cy - Math.cos(a) * r]
  g.save()
  for (const b of bars) {
    const on = b.length > 0
    // 有活动的日子再少也要比空日子长出一截，不然看不出来
    const r1 = o.inner + (on ? stub * 2 + (depth - stub * 2) * Math.min(1, b.length) : stub)
    g.fillStyle = on ? o.colors.tone[providerTone(b.provider ?? '')] : b.date > o.through ? o.colors.ahead : o.colors.idle
    g.globalAlpha = o.active && o.active !== b.date ? 0.35 : 1
    g.beginPath()
    g.moveTo(...at(o.inner, b.angle - half))
    g.lineTo(...at(r1, b.angle - half))
    g.lineTo(...at(r1, b.angle + half))
    g.lineTo(...at(o.inner, b.angle + half))
    g.closePath()
    g.fill()
  }
  g.globalAlpha = 1
  const active = o.active ? bars.find((b) => b.date === o.active) : undefined
  if (active) {
    // 空日子的线太短，圆心这一侧再加一个刻度才找得到
    g.strokeStyle = o.colors.fg
    g.lineWidth = 2
    g.beginPath()
    g.moveTo(...at(o.inner - 3, active.angle))
    g.lineTo(...at(o.inner - 11, active.angle))
    g.stroke()
  }
  if (o.months) {
    const m = o.months
    g.font = m.font
    g.fillStyle = o.colors.fg2
    g.textAlign = 'center'
    g.textBaseline = 'alphabetic'
    for (let i = 0; i < 12; i++) {
      const days = bars.filter((b) => Number(b.date.slice(5, 7)) === i + 1)
      if (!days.length) continue
      const name = m.names[i] ?? ''
      const a = (days[0]!.angle + days[days.length - 1]!.angle) / 2
      const w = g.measureText(name).width
      const h = m.size * 0.74
      // 横着的字在左右两侧比在上下两端更占半径
      const [x, y] = at(o.inner - RING_GAP - (Math.abs(Math.sin(a)) * w + Math.abs(Math.cos(a)) * h) / 2, a)
      g.fillText(name, x, y + h / 2)
    }
  }
  g.restore()
}

/** 线从半径的几成处长出来 */
const RING_INNER = 0.58

/** 边长（或窄的那边）是 side 的框里年轮的几个半径。core 是月份以内、能放字的圆 */
export function ringRadii(g: CanvasRenderingContext2D, side: number, m?: RingMonths): { outer: number; inner: number; core: number } {
  const outer = side / 2 - 2
  const inner = outer * RING_INNER
  if (!m) return { outer, inner, core: inner - 8 }
  g.save()
  g.font = m.font
  const widest = Math.max(...m.names.map((n) => g.measureText(n).width))
  g.restore()
  return { outer, inner, core: inner - RING_GAP - widest }
}

// ---- 文字 ----

interface TextStyle {
  size: number
  weight?: 400 | 500 | 600
  color?: string
  /** 放不下时最小缩到多少；不给就不缩，直接截断 */
  min?: number
  align?: 'left' | 'center' | 'right'
}

// 中文里不该出现在行首 / 行尾的标点
const NO_START = /^[\s，。、；：？！）」』】》〉”’%,.;:?!)\]}…ー々ぁぃぅぇぉっゃゅょァィゥェォッャュョ]/
const NO_END = /[（「『【《〈“‘([{$]$/

/** 切成可以断行的小段：英文按词，中日文按词典里的词，标点跟着前后的字走，「的」「了」不放在行首 */
function pieces(s: string): string[] {
  const raw =
    'Segmenter' in Intl
      ? Array.from(new Intl.Segmenter(locale.value, { granularity: 'word' }).segment(s), (x) => x.segment)
      : (s.match(/\s+|[\u3000-\u9fff\uff00-\uffef]|[^\s\u3000-\u9fff\uff00-\uffef]+/g) ?? [])
  const out: string[] = []
  for (const p of raw) {
    const prev = out[out.length - 1]
    // 拉丁字母之间没有空格就不断（gpt-5.1、github.com/x）
    const glued = prev !== undefined && /[!-~]$/.test(prev) && /^[!-~]/.test(p)
    if (prev !== undefined && (glued || NO_START.test(p) || p === '的' || p === '了' || NO_END.test(prev))) out[out.length - 1] = prev + p
    else out.push(p)
  }
  return out
}

class Pen {
  constructor(
    readonly g: CanvasRenderingContext2D,
    readonly c: CardColors,
    readonly family: string,
  ) {
    g.textBaseline = 'alphabetic'
  }

  font(size: number, weight: number = 400): string {
    return `${weight} ${size}px ${this.family}`
  }

  width(s: string, size: number, weight?: number): number {
    this.g.font = this.font(size, weight)
    return this.g.measureText(s).width
  }

  /** 数字和大写字母的高度：排版按它对齐，不按行框 */
  cap(size: number, weight?: number): number {
    this.g.font = this.font(size, weight)
    return this.g.measureText('0').actualBoundingBoxAscent || size * 0.72
  }

  ellipsize(s: string, max: number, size: number, weight?: number): string {
    if (this.width(s, size, weight) <= max) return s
    const chars = Array.from(s)
    let lo = 0
    let hi = chars.length
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.width(`${chars.slice(0, mid).join('').trimEnd()}…`, size, weight) <= max) lo = mid
      else hi = mid - 1
    }
    return `${chars.slice(0, lo).join('').trimEnd()}…`
  }

  /** 能放下整句的字号，最小到 min */
  fit(s: string, max: number, st: TextStyle): number {
    let size = st.size
    const min = st.min ?? st.size
    while (size > min && this.width(s, size, st.weight) > max) size--
    return size
  }

  /** 画一行，y 是基线。返回实际画出来的宽度 */
  text(s: string, x: number, y: number, max: number, st: TextStyle): number {
    const size = this.fit(s, max, st)
    const shown = this.ellipsize(s, max, size, st.weight)
    this.g.font = this.font(size, st.weight)
    this.g.fillStyle = st.color ?? this.c.fg
    this.g.textAlign = st.align ?? 'left'
    this.g.fillText(shown, x, y)
    return this.g.measureText(shown).width
  }

  /** 折行，并把各行收得差不多长：不留只有一两个词的尾行 */
  wrap(s: string, max: number, lines: number, size: number, weight?: number): string[] {
    const natural = this.breakLines(s, max, lines, size, weight)
    if (natural.length < 2 || natural[natural.length - 1]!.endsWith('…')) return natural
    let best = natural
    for (let w = max - size; w > max * 0.55; w -= size / 2) {
      const next = this.breakLines(s, w, lines + 1, size, weight)
      if (next.length > natural.length) break
      best = next
    }
    return best
  }

  private breakLines(s: string, max: number, lines: number, size: number, weight?: number): string[] {
    const out: string[] = []
    let cur = ''
    for (const p of pieces(s.trim())) {
      if (cur && this.width((cur + p).trimEnd(), size, weight) > max) {
        out.push(cur.trimEnd())
        cur = p.trimStart()
      } else {
        cur += p
      }
      // 一个词就比整行宽：按字拆
      while (this.width(cur.trimEnd(), size, weight) > max) {
        const chars = Array.from(cur)
        let n = chars.length - 1
        while (n > 1 && this.width(chars.slice(0, n).join(''), size, weight) > max) n--
        if (n < 1 || chars.length < 2) break
        out.push(chars.slice(0, n).join(''))
        cur = chars.slice(n).join('')
      }
    }
    if (cur.trim()) out.push(cur.trimEnd())
    if (out.length <= lines) return out
    const kept = out.slice(0, lines)
    kept[lines - 1] = this.ellipsize(`${kept[lines - 1]}${out.slice(lines).join('')}`, max, size, weight)
    return kept
  }

  /** 画折好的几行，y 是第一行的基线 */
  lines(ls: string[], x: number, y: number, lh: number, st: TextStyle) {
    this.g.font = this.font(st.size, st.weight)
    this.g.fillStyle = st.color ?? this.c.fg
    this.g.textAlign = 'left'
    ls.forEach((l, i) => this.g.fillText(l, x, y + i * lh))
  }

  rule(x: number, y: number, w: number) {
    this.g.fillStyle = this.c.line
    this.g.fillRect(x, Math.round(y), w, 2)
  }

  rect(color: string, x: number, y: number, w: number, h: number) {
    this.g.fillStyle = color
    this.g.fillRect(x, y, w, h)
  }
}

// ---- 内容 ----

const SMALL = 22
const REPO = 'github.com/Jannchie/harl'

interface Stat {
  value: string
  label: string
}

const day = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number)
  return new Intl.DateTimeFormat(locale.value, { month: 'short', day: 'numeric' }).format(new Date(y!, m! - 1, d!))
}

/** 能放进图里的数，按重要性排；是 0 的不放 */
function statsOf(r: YearReport, o: CardOptions): Stat[] {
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
function cardModel(id: string): string {
  return priceCard(id) || PUBLIC_MODEL.test(id) ? modelLabel(id) : t('yearCard.otherModel')
}

interface Scene {
  p: Pen
  r: YearReport
  o: CardOptions
  bars: RingBar[]
  stats: Stat[]
}

/** 年轮连同圆心里的数，画在 w × h 的框里；through 写不写在圆心由版面定 */
function drawRing({ p, r, bars }: Scene, x: number, y: number, w: number, h: number, withThrough: boolean) {
  const months = { names: monthNames('short'), font: p.font(SMALL), size: SMALL }
  const { outer, inner, core } = ringRadii(p.g, Math.min(w, h), months)
  const cx = x + w / 2
  const cy = y + h / 2
  paintYearRing(p.g, bars, { cx, cy, outer, inner, colors: p.c, through: r.through, months })
  if (!r.totals.tokens) return
  // 圆里越靠下弦越短，每行按自己那一行底边的弦长收
  const chord = (bottom: number) => 2 * Math.sqrt(Math.max(0, (core - 4) ** 2 - (bottom - cy) ** 2))
  const big = { size: Math.round(core * 0.62), min: 32, weight: 600, align: 'center' } as const
  const value = fmtBig(r.totals.tokens)
  const room = core * 2 - 16
  const cap = p.cap(p.fit(value, room, big), 600)
  const small = Math.max(SMALL, Math.round(core * 0.17))
  const step = Math.round(small * 1.5)
  const top = cy - (cap + step * (withThrough ? 2 : 1)) / 2
  p.text(value, cx, top + cap, room, big)
  p.text(t('yearCard.tokens'), cx, top + cap + step, chord(top + cap + step), { size: small, min: SMALL, align: 'center' })
  const third = top + cap + step * 2
  if (withThrough) p.text(throughText(r), cx, third, chord(third), { size: SMALL, min: 18, color: p.c.fg2, align: 'center' })
}

const throughText = (r: YearReport) => t('yearCard.through', { date: day(r.through) })

interface LegendItem {
  text: string
  color: string
}
const LEGEND_ROW = 32
const LEGEND_GAP = 28
const legendWidth = (p: Pen, i: LegendItem) => 26 + p.width(i.text, SMALL)

/** 颜色对应哪个 harness。一行放不下先去掉占比，再折成几行；圈上有的颜色这里一定都有 */
function legendRows({ p, r }: Scene, w: number): LegendItem[][] {
  const used = r.providers.filter((v) => v.value > 0)
  const items = (pct: boolean) => used.map((v) => ({ text: providerName(v.name) + (pct ? ` ${fmtShare(v.share)}` : ''), color: p.c.tone[providerTone(v.name)] }))
  const total = (row: LegendItem[]) => row.reduce((a, i) => a + legendWidth(p, i) + LEGEND_GAP, -LEGEND_GAP)
  const full = items(used.length > 1)
  if (total(full) <= w) return full.length ? [full] : []
  const rows: LegendItem[][] = [[]]
  for (const i of items(false)) {
    const row = rows[rows.length - 1]!
    if (row.length && total([...row, i]) > w) rows.push([i])
    else row.push(i)
  }
  return rows
}

/** y 是最后一行的基线 */
function drawLegend(p: Pen, rows: LegendItem[][], x: number, y: number, w: number, align: 'left' | 'center') {
  rows.forEach((row, k) => {
    const by = y - (rows.length - 1 - k) * LEGEND_ROW
    const total = row.reduce((a, i) => a + legendWidth(p, i) + LEGEND_GAP, -LEGEND_GAP)
    let at = align === 'center' ? x + Math.max(0, w - total) / 2 : x
    for (const i of row) {
      p.rect(i.color, at, by - 16, 16, 16)
      p.text(i.text, at + 26, by, w - 26, { size: SMALL, color: p.c.fg2 })
      at += legendWidth(p, i) + LEGEND_GAP
    }
  })
}

function drawMark(p: Pen, x: number, y: number, right: number | null) {
  const w = p.text('harl', x, y, 200, { size: 30, weight: 600 })
  if (right === null) p.text(REPO, x + w + 20, y, 340, { size: SMALL, color: p.c.fg2 })
  else p.text(REPO, right, y, 500, { size: SMALL, color: p.c.fg2, align: 'right' })
}

/** 24 小时：每小时一根柱，最忙的那根用正文色 */
function drawRhythm({ p, r }: Scene, x: number, y: number, w: number, h: number) {
  const hours = r.rhythm.hours
  const max = Math.max(...hours)
  p.text(t('yearCard.peak', { time: `${pad(r.rhythm.peakHour)}:00` }), x, y + 20, w, { size: 26, min: SMALL, weight: 500 })
  const base = y + h - 32
  const top = y + 44
  const pitch = w / 24
  hours.forEach((n, i) => {
    const bh = n > 0 ? Math.max(4, (n / max) * (base - top)) : 2
    p.rect(i === r.rhythm.peakHour ? p.c.fg : n > 0 ? p.c.idle : p.c.line, x + i * pitch, base - bh, pitch * 0.68, bh)
  })
  for (const i of [0, 6, 12, 18]) p.text(String(i), x + i * pitch, y + h, pitch * 5, { size: SMALL, color: p.c.fg2 })
}

/** 标题加几行「名字 —— 占比」 */
function drawList(p: Pen, title: string, rows: { name: string; share: number }[], x: number, y: number, w: number) {
  p.text(title, x, y + 20, w, { size: 26, min: SMALL, weight: 500 })
  rows.forEach((row, i) => {
    const by = y + 20 + LIST_ROW * (i + 1)
    const pw = p.text(fmtShare(row.share), x + w, by, w / 3, { size: 24, align: 'right', color: p.c.fg2 })
    p.text(row.name, x, by, w - pw - 16, { size: 24, min: SMALL })
  })
}
const LIST_ROW = 42

/** 把一行平均分成 n 栏 */
const columns = (x: number, w: number, n: number, gap: number) => {
  const cw = (w - gap * (n - 1)) / n
  return Array.from({ length: n }, (_, i) => ({ x: x + i * (cw + gap), w: cw }))
}

function drawPortrait(s: Scene) {
  const { p, r, o } = s
  const { w: W, h: H } = CARD_SIZE.portrait
  const M = 72
  const w = W - M * 2
  const GAP = 32
  const PAD = 30
  const YEAR = 176

  // 页眉：年份压左边，右半栏是性格
  const yearW = p.text(String(r.year), M, M + p.cap(YEAR, 600), w, { size: YEAR, weight: 600 })
  const headH = p.cap(YEAR, 600)
  const px = Math.max(M + yearW + 40, M + w / 2 + 16)
  const pw = M + w - px
  if (r.totals.activeDays) {
    const who = personaText(r.persona)
    const st = { size: 42, min: 30, weight: 500 } as const
    const cap = p.cap(p.fit(who.name, pw, st), 500)
    p.text(who.name, px, M + cap, pw, st)
    p.lines(p.wrap(who.line, pw, 3, 25), px, M + cap + 42, 34, { size: 25, color: p.c.fg2 })
  } else {
    p.lines(p.wrap(t('yearCard.empty'), pw, 3, 32, 500), px, M + p.cap(32, 500), 42, { size: 32, weight: 500 })
  }
  const top = M + headH + 38

  // 页脚
  const foot = H - M
  drawMark(p, M, foot, M + w)
  let bottom = foot - 52
  p.rule(M, bottom, w)

  // 榜单和作息：有几块分几栏
  const models = r.models.filter((m) => m.value > 0)
  const projects = o.showProjects ? r.projects.filter((m) => m.value > 0) : []
  const busy = r.rhythm.hours.some((n) => n > 0)
  // 省下的钱也是费用：关了费用就不提。最多 3 条，横着排
  const facts = r.facts
    .filter((f) => Number.isFinite(f.value) && (o.showCost || f.id !== 'cacheSaved'))
    .slice(0, 3)
    .map(factText)
  const rows = Math.min(facts.length ? 3 : 5, Math.max(models.length, projects.length, busy ? 3 : 0))
  const blocks: ((x: number, y: number, bw: number, h: number) => void)[] = []
  if (models.length) blocks.push((x, y, bw) => drawList(p, t('yearCard.topModels'), models.slice(0, rows).map((m) => ({ name: cardModel(m.name), share: m.share })), x, y, bw))
  if (projects.length) blocks.push((x, y, bw) => drawList(p, t('yearCard.topProjects'), projects.slice(0, rows), x, y, bw))
  if (busy) blocks.push((x, y, bw, h) => drawRhythm(s, x, y, bw, h))
  if (blocks.length) {
    const h = 20 + LIST_ROW * rows
    const y = bottom - PAD - h
    columns(M, w, blocks.length, GAP).forEach((c, i) => blocks[i]!(c.x, y, c.w, h))
    bottom = y - PAD
    p.rule(M, bottom, w)
  }

  if (facts.length) {
    const cols = columns(M, w, facts.length, GAP)
    const wrapped = facts.map((f, i) => p.wrap(f.label, cols[i]!.w, 3, SMALL))
    const cap = p.cap(42, 500)
    const h = cap + 8 + 29 * Math.max(...wrapped.map((l) => l.length))
    const y = bottom - PAD - h
    facts.forEach((f, i) => {
      p.text(f.value, cols[i]!.x, y + cap, cols[i]!.w, { size: 42, min: 26, weight: 500 })
      p.lines(wrapped[i]!, cols[i]!.x, y + cap + 37, 29, { size: SMALL, color: p.c.fg2 })
    })
    bottom = y - PAD
    p.rule(M, bottom, w)
  }

  const legend = legendRows(s, w)
  if (legend.length) drawLegend(p, legend, M, bottom - 26, w, 'left')
  bottom -= legend.length ? 26 + LEGEND_ROW * legend.length + 16 : PAD

  // 剩下的高度全给年轮；旁边没有数字可放时它独占整行
  const area = bottom - top
  const n = s.stats.length
  const sw = n ? 232 : 0
  const ringW = n ? w - sw - 24 : w
  drawRing(s, M, top, ringW, area, r.ongoing)
  if (n) {
    const x = M + w - sw
    const cap = p.cap(46, 500)
    const block = cap + 32
    // 撑满年轮的高度；少的时候保持间距，整组居中
    const pitch = n > 1 ? Math.min(124, (area - 24 - block) / (n - 1)) : 0
    let y = top + (area - pitch * (n - 1) - block) / 2
    s.stats.forEach((v, i) => {
      if (i) p.rule(x, y - (pitch - block) / 2 - 1, sw)
      p.text(v.value, x, y + cap, sw, { size: 46, min: 28, weight: 500 })
      p.text(v.label, x, y + block, sw, { size: SMALL, min: 20, color: p.c.fg2 })
      y += pitch
    })
  }
}

function drawLandscape(s: Scene) {
  const { p, r, o } = s
  const { w: W, h: H } = CARD_SIZE.landscape
  const M = 48
  const foot = H - M
  const lw = 500
  const rw = W - M * 2 - lw - 32
  const rx = W - M - rw

  // 右边是年轮，图例和左边的页脚同一条基线
  const legend = legendRows(s, rw)
  drawLegend(p, legend, rx, foot, rw, 'center')
  const ringTop = M - 14
  drawRing(s, rx, ringTop, rw, foot - legend.length * LEGEND_ROW - 10 - ringTop, false)

  drawMark(p, M, foot, null)

  const cap = p.cap(124, 600)
  const yearW = p.text(String(r.year), M, M + cap, lw, { size: 124, weight: 600 })
  if (r.ongoing) p.text(throughText(r), M + yearW + 24, M + cap, lw - yearW - 24, { size: SMALL, min: 18, color: p.c.fg2 })
  let y = M + cap + 32
  if (!r.totals.activeDays) {
    p.text(t('yearCard.empty'), M, y + 26, lw, { size: 32, min: 24, weight: 500 })
    return
  }
  const who = personaText(r.persona)
  p.text(who.name, M, y + 25, lw, { size: 34, min: 26, weight: 500 })
  const line = p.wrap(who.line, lw, 2, SMALL)
  p.lines(line, M, y + 62, 30, { size: SMALL, color: p.c.fg2 })
  y += 62 + 30 * (line.length - 1) + 24

  // 剩下的高度由最多三行、每行两格的数字平分
  const cells: Stat[] = s.stats.slice(0, 4)
  if (cells.length % 2) cells.pop()
  if (!cells.length) cells.push(...s.stats.slice(0, 1))
  const model = r.models.find((m) => m.value > 0)
  const project = o.showProjects ? r.projects.find((m) => m.value > 0) : undefined
  const named: Stat[] = []
  if (model) named.push({ value: cardModel(model.name), label: t('yearCard.topModel') })
  if (project) named.push({ value: project.name, label: t('yearCard.topProject') })
  const rows: Stat[][] = []
  for (let i = 0; i < cells.length; i += 2) rows.push(cells.slice(i, i + 2))
  if (named.length) rows.push(named)
  const room = foot - 44 - y
  const pitch = Math.min(98, room / Math.max(1, rows.length))
  rows.forEach((row, i) => {
    const ry = y + i * pitch
    const isName = row === named
    p.rule(M, ry, lw)
    columns(M, lw, row.length, GAP_L).forEach((c, k) => {
      const v = row[k]!
      const vcap = isName ? 20 : 28
      const text = vcap + 28
      const ty = ry + (pitch - text) / 2 + 1
      p.text(v.value, c.x, ty + vcap, c.w, { size: isName ? 28 : 38, min: isName ? SMALL : 28, weight: 500 })
      p.text(v.label, c.x, ty + text, c.w, { size: SMALL, min: 18, color: p.c.fg2 })
    })
  })
}
const GAP_L = 24

// ---- 对外 ----

/** 等界面字体就位；拿不到（离线、旧浏览器）也只等一会儿，用回退字体照样画 */
async function fontsReady(family: string) {
  if (!document.fonts) return
  const load = Promise.all([400, 500, 600].map((w) => document.fonts.load(`${w} 40px ${family}`, 'harl 0123'))).then(() => document.fonts.ready)
  await Promise.race([load.catch(() => undefined), new Promise((done) => setTimeout(done, 3000))])
}

// 同一块画布上后发起的那次为准：等字体期间选项又变了，先前的就不画
const latest = new WeakMap<HTMLCanvasElement, number>()

export async function drawYearCard(canvas: HTMLCanvasElement, r: YearReport, o: CardOptions): Promise<void> {
  const run = (latest.get(canvas) ?? 0) + 1
  latest.set(canvas, run)
  const family = getComputedStyle(document.documentElement).getPropertyValue('--font-sans').trim() || getComputedStyle(document.body).fontFamily || 'sans-serif'
  await fontsReady(family)
  if (latest.get(canvas) !== run) return
  const { w, h } = CARD_SIZE[o.format]
  // 改尺寸会清空画布，放在等待之后：预览不会先白一下
  canvas.width = w
  canvas.height = h
  // 汉字的写法跟语言走
  canvas.lang = locale.value
  const g = canvas.getContext('2d')
  if (!g) throw new Error('canvas 2d is not available')
  const p = new Pen(g, CARD_COLORS[o.scheme], family)
  p.rect(p.c.bg, 0, 0, w, h)
  const s: Scene = { p, r, o, bars: yearRing(r.days), stats: statsOf(r, o) }
  if (o.format === 'portrait') drawPortrait(s)
  else drawLandscape(s)
}

export async function yearCardBlob(r: YearReport, o: CardOptions): Promise<Blob> {
  const canvas = document.createElement('canvas')
  await drawYearCard(canvas, r, o)
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('canvas.toBlob returned nothing'))), 'image/png')
  })
}
