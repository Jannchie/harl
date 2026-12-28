// 年度报告的分享图：直接用 Canvas 2D 画，不截 DOM。长图（yearCardLong.ts）、竖版 1080×1440、横版 1200×630，深浅两套，语言由选项定。
// 竖版是自下而上算的：页脚、榜单、趣味换算先占掉各自要的高度，剩下的全给星图；数据少了就少一块，不留空位。
import { inLocale, t } from '../i18n'
import type { CardOptions, YearReport } from './yearTypes'
import { fmtShare, pad } from './format'
import { layoutLong } from './yearCardLong'
import { cardModel, columns, drawGalaxy, drawLegend, drawMark, legendRow, legendRows, type Scene, type Stat, statsOf, throughText } from './yearCardParts'
import { CARD_COLORS, Pen } from './yearCardPen'
import { factText } from './yearText'

const CARD_SIZE = {
  portrait: { w: 1080, h: 1440 },
  landscape: { w: 1200, h: 630 },
}
const SMALL = 22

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

function drawPortrait(s: Scene) {
  const { p, r } = s
  const { w: W, h: H } = CARD_SIZE.portrait
  const M = 72
  const w = W - M * 2
  const GAP = 32
  const PAD = 30
  const YEAR = 176

  // 页眉：年份压左边，没过完的年在右边写截到哪天
  const headH = p.cap(YEAR, 600)
  p.text(String(r.year), M, M + headH, w, { size: YEAR, weight: 600 })
  if (r.ongoing) p.text(throughText(r), M + w, M + headH, w / 2 - 40, { size: 26, min: SMALL, color: p.c.fg2, align: 'right' })
  const top = M + headH + 38

  // 页脚
  const foot = H - M
  drawMark(s, M, foot, M + w)
  let bottom = foot - 52
  p.rule(M, bottom, w)

  // 榜单和作息：有几块分几栏
  const { models, languages } = r
  const busy = r.rhythm.hours.some((n) => n > 0)
  // 最多 3 条，横着排。打字那条要带上折算的前提，说明长，只在页面上放
  const facts = r.facts.filter((f) => f.id !== 'typing').slice(0, 3).map(factText)
  const rows = Math.min(facts.length ? 3 : 5, Math.max(models.length, languages.length, busy ? 3 : 0))
  const blocks: ((x: number, y: number, bw: number, h: number) => void)[] = []
  if (models.length) blocks.push((x, y, bw) => drawList(p, t('yearCard.topModels'), models.slice(0, rows).map((m) => ({ name: cardModel(m.name), share: m.share })), x, y, bw))
  if (languages.length) blocks.push((x, y, bw) => drawList(p, t('yearCard.topLanguages'), languages.slice(0, rows), x, y, bw))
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
    const wrapped = facts.map((f, i) => p.wrap(f.label, cols[i]!.w, 2, SMALL))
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
  if (legend.length) drawLegend(s, legend, M, bottom - 26, w, 'left')
  bottom -= legend.length ? 26 + legendRow(SMALL) * legend.length + 16 : PAD

  // 剩下的高度全给星图；旁边没有数字可放时它独占整行
  const area = bottom - top
  const n = s.stats.length
  const sw = n ? 232 : 0
  const ringW = n ? w - sw - 24 : w
  drawGalaxy(s, M, top, ringW, area)
  if (n) {
    const x = M + w - sw
    const cap = p.cap(46, 500)
    const block = cap + 32
    // 撑满星图的高度；少的时候保持间距，整组居中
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
  const { p, r } = s
  const { w: W, h: H } = CARD_SIZE.landscape
  const M = 48
  const foot = H - M
  const lw = 500
  const rw = W - M * 2 - lw - 32
  const rx = W - M - rw

  // 右边是星图，图例和左边的页脚同一条基线
  const legend = legendRows(s, rw)
  drawLegend(s, legend, rx, foot, rw, 'center')
  const ringTop = M - 14
  drawGalaxy(s, rx, ringTop, rw, foot - legend.length * legendRow(SMALL) - 10 - ringTop)

  drawMark(s, M, foot, null)

  const cap = p.cap(124, 600)
  const yearW = p.text(String(r.year), M, M + cap, lw, { size: 124, weight: 600 })
  if (r.ongoing) p.text(throughText(r), M + yearW + 24, M + cap, lw - yearW - 24, { size: SMALL, min: 18, color: p.c.fg2 })
  let y = M + cap + 32
  // 剩下的高度由最多四行、每行两格的数字平分
  const cells: Stat[] = s.stats.slice(0, 6)
  if (cells.length % 2) cells.pop()
  if (!cells.length) cells.push(...s.stats.slice(0, 1))
  const named: Stat[] = []
  if (r.models[0]) named.push({ value: cardModel(r.models[0].name), label: t('yearCard.topModel') })
  if (r.languages[0]) named.push({ value: r.languages[0].name, label: t('yearCard.topLanguage') })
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

/** 长图的高度要排完才知道 */
function layout(s: Scene): { w: number; h: number; draw: () => void } {
  if (s.o.format === 'long') return layoutLong(s)
  return { ...CARD_SIZE[s.o.format], draw: () => (s.o.format === 'portrait' ? drawPortrait(s) : drawLandscape(s)) }
}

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
  const g = canvas.getContext('2d')
  if (!g) throw new Error('canvas 2d is not available')
  // 汉字的写法跟语言走
  canvas.lang = o.locale
  const p = new Pen(g, CARD_COLORS[o.scheme], family)
  inLocale(o.locale, () => {
    const s: Scene = { p, r, o, stats: statsOf(r, o), small: SMALL }
    const { w, h, draw } = layout(s)
    // 改尺寸会清空画布，放在等待之后：预览不会先白一下
    canvas.width = w
    canvas.height = h
    p.reset()
    p.rect(p.c.bg, 0, 0, w, h)
    draw()
  })
}

export async function yearCardBlob(r: YearReport, o: CardOptions): Promise<Blob> {
  const canvas = document.createElement('canvas')
  await drawYearCard(canvas, r, o)
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('canvas.toBlob returned nothing'))), 'image/png')
  })
}
