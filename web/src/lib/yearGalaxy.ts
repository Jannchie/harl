// 年度报告的星图：每个会话一颗星，绕一圈是一年，离圆心越远那天开始得越晚，大小是 tokens，颜色是 harness。
// 星点下面按疏密铺一层云气。星光要有暗处衬着，所以浅色下也画在深色圆盘上，圆盘外的月份才跟着页面走。
// 页面（YearGalaxy.vue）和分享图（yearCard.ts）是同一个画法；圆心里的字由调用方放。
import { pad } from './format'
import { providerTone, type ProviderTone } from './providers'
import type { YearStar } from './yearTypes'

export interface GalaxyPaint {
  cx: number
  cy: number
  /** 一天的开头和结尾落在哪个半径 */
  inner: number
  outer: number
  /** 圆盘的配色，总是深色那套 */
  colors: { bg: string; fg: string; fg2: string; line: string; tone: Record<ProviderTone, string> }
  /** 圆心一侧从几点算起：最闲的时候，这样熬过零点的活动不会被切成两半 */
  startHour: number
  /** 月份和钟点；不给就不标 */
  labels?: GalaxyLabels
}

export interface GalaxyLabels {
  /** 十二个月的名字 */
  months: string[]
  /** 月份在圆盘外，用页面的文字色 */
  color: string
  family: string
  size: number
}

type Point = [number, number]
const TURN = Math.PI * 2
/** 最外圈到月份的距离 */
const LABEL_GAP = 10
const INNER = 0.38

/** 边长（或窄的那边）是 side 的框里的半径。core 是能放字的圆 */
export function galaxyRadii(g: CanvasRenderingContext2D, side: number, l?: GalaxyLabels): { outer: number; inner: number; core: number } {
  let outer = side / 2 - 2
  if (l) {
    g.save()
    g.font = `400 ${l.size}px ${l.family}`
    outer -= LABEL_GAP + Math.max(...l.months.map((m) => g.measureText(m).width))
    g.restore()
  }
  const inner = outer * INNER
  return { outer, inner, core: inner - 6 }
}

/** 每次画出来都一样的随机数：预览和导出不能是两张图 */
function seeded(seed: number) {
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647
}

const place = (o: GalaxyPaint, r: number, a: number): Point => [o.cx + Math.sin(a) * r, o.cy - Math.cos(a) * r]
/** 0–1，一天里的位置，从 startHour 算起 */
const depthOf = (o: GalaxyPaint, hour: number) => ((hour - o.startHour + 24) % 24) / 24
const radiusOf = (o: GalaxyPaint, hour: number) => o.inner + (o.outer - o.inner) * depthOf(o, hour)
const starRadius = (o: GalaxyPaint, size: number) => o.outer * (0.0022 + 0.0135 * size)

/** 一团边缘化开的光。几千颗星共用，不逐个建渐变；颜色可以是任何 CSS 写法，所以用遮罩而不是拼 rgba */
function puff(color: string, core: number): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = c.height = 128
  const g = c.getContext('2d')!
  g.fillStyle = color
  g.fillRect(0, 0, 128, 128)
  const mask = g.createRadialGradient(64, 64, 0, 64, 64, 64)
  mask.addColorStop(0, 'rgba(0,0,0,1)')
  mask.addColorStop(core, 'rgba(0,0,0,0.42)')
  mask.addColorStop(1, 'rgba(0,0,0,0)')
  g.globalCompositeOperation = 'destination-in'
  g.fillStyle = mask
  g.fillRect(0, 0, 128, 128)
  return c
}

function puffs(o: GalaxyPaint, core: number) {
  const made = new Map<ProviderTone, HTMLCanvasElement>()
  return (tone: ProviderTone) => {
    let p = made.get(tone)
    if (!p) made.set(tone, (p = puff(o.colors.tone[tone], core)))
    return p
  }
}

const stamp = (g: CanvasRenderingContext2D, img: HTMLCanvasElement, [x, y]: Point, r: number) => g.drawImage(img, x - r, y - r, r * 2, r * 2)

/** 云气：把一年切成小格，格里会话越多、越大就越浓。按格画而不是按星画，忙的地方不会叠成一片白 */
const GAS_DAYS = 120
const GAS_HOURS = 24
function paintGas(g: CanvasRenderingContext2D, stars: YearStar[], o: GalaxyPaint) {
  const cells = new Map<number, { sum: number; tones: Map<ProviderTone, number> }>()
  for (const s of stars) {
    const key = (Math.floor((s.angle / TURN) * GAS_DAYS) % GAS_DAYS) * GAS_HOURS + Math.floor(depthOf(o, s.hour) * GAS_HOURS)
    const cell = cells.get(key) ?? { sum: 0, tones: new Map() }
    const w = 0.15 + s.size
    const tone = providerTone(s.provider)
    cell.sum += w
    cell.tones.set(tone, (cell.tones.get(tone) ?? 0) + w)
    cells.set(key, cell)
  }
  const top = Math.max(...[...cells.values()].map((c) => c.sum))
  const rnd = seeded(7)
  const of = puffs(o, 0.4)
  const span = o.outer - o.inner
  for (const [key, cell] of cells) {
    const tone = [...cell.tones].sort((a, b) => b[1] - a[1])[0]![0]
    const v = (cell.sum / top) ** 0.55
    const day = Math.floor(key / GAS_HOURS)
    for (let k = 0; k < 3; k++) {
      const a = ((day + rnd() * 1.6 - 0.3) / GAS_DAYS) * TURN
      const depth = ((key % GAS_HOURS) + rnd() * 1.6 - 0.3) / GAS_HOURS
      g.globalAlpha = 0.3 * v
      stamp(g, of(tone), place(o, o.inner + span * depth, a), span * (0.09 + 0.2 * v * (0.5 + rnd())))
    }
  }
}

/** 最亮的几颗带十字光芒 */
const FLARES = 18

function paintStars(g: CanvasRenderingContext2D, stars: YearStar[], o: GalaxyPaint) {
  const rnd = seeded(11)
  const of = puffs(o, 0.3)
  const sorted = [...stars].sort((a, b) => a.size - b.size)
  sorted.forEach((s, i) => {
    const tone = providerTone(s.provider)
    // 同一时刻开的一批子 agent 会叠在一点上，散开一点
    const at = place(o, radiusOf(o, s.hour) + (rnd() - 0.5) * o.outer * 0.012, s.angle + (rnd() - 0.5) * 0.02)
    const r = starRadius(o, s.size)
    g.globalAlpha = 0.12 + 0.5 * s.size
    stamp(g, of(tone), at, r * 3.2)
    g.globalAlpha = 0.55 + 0.45 * s.size
    g.fillStyle = o.colors.tone[tone]
    g.beginPath()
    g.arc(...at, r * 0.62, 0, TURN)
    g.fill()
    if (s.size < 0.2) return
    g.fillStyle = '#fff'
    g.globalAlpha = Math.min(0.95, 0.35 + s.size)
    g.beginPath()
    g.arc(...at, r * 0.34, 0, TURN)
    g.fill()
    if (i < sorted.length - FLARES) return
    const reach = r * 4.5
    for (const [dx, dy] of [[1, 0], [0, 1]] as const) {
      const ray = g.createLinearGradient(at[0] - dx * reach, at[1] - dy * reach, at[0] + dx * reach, at[1] + dy * reach)
      ray.addColorStop(0, 'rgba(255,255,255,0)')
      ray.addColorStop(0.5, 'rgba(255,255,255,0.8)')
      ray.addColorStop(1, 'rgba(255,255,255,0)')
      g.strokeStyle = ray
      g.lineWidth = Math.max(0.6, r * 0.14)
      g.beginPath()
      g.moveTo(at[0] - dx * reach, at[1] - dy * reach)
      g.lineTo(at[0] + dx * reach, at[1] + dy * reach)
      g.stroke()
    }
  })
}

const HOURS = [0, 6, 12, 18]

function disc(g: CanvasRenderingContext2D, o: GalaxyPaint) {
  g.beginPath()
  g.arc(o.cx, o.cy, o.outer, 0, TURN)
}

export function paintGalaxy(g: CanvasRenderingContext2D, stars: YearStar[], o: GalaxyPaint) {
  g.save()
  g.fillStyle = o.colors.bg
  disc(g, o)
  g.fill()
  g.strokeStyle = o.colors.line
  g.lineWidth = Math.max(0.6, o.outer / 400)
  for (const r of [o.inner, o.outer, ...HOURS.map((h) => radiusOf(o, h))]) {
    g.globalAlpha = 0.6
    g.beginPath()
    g.arc(o.cx, o.cy, r, 0, TURN)
    g.stroke()
  }
  if (stars.length) {
    g.save()
    disc(g, o)
    g.clip()
    // 云气按原色叠，忙的地方只会变浓；星光才提亮
    paintGas(g, stars, o)
    g.globalCompositeOperation = 'screen'
    paintStars(g, stars, o)
    g.restore()
  }
  g.globalAlpha = 1
  const l = o.labels
  if (l) {
    g.textAlign = 'center'
    g.textBaseline = 'middle'
    g.fillStyle = l.color
    g.font = `400 ${l.size}px ${l.family}`
    l.months.forEach((name, i) => {
      const a = ((i + 0.5) / 12) * TURN
      const w = g.measureText(name).width
      // 横着的字在左右两侧比在上下两端更占半径
      g.fillText(name, ...place(o, o.outer + LABEL_GAP + (Math.abs(Math.sin(a)) * w + Math.abs(Math.cos(a)) * l.size) / 2, a))
    })
    // 钟点沿着 12 点方向写在各自的圈上，描一圈底色，压在星上也认得出
    g.fillStyle = o.colors.fg2
    // 圆盘小的时候圈距也小，字跟着收，不然几个钟点会连成一串
    const size = Math.min(l.size * 0.82, ((o.outer - o.inner) / HOURS.length) * 0.5)
    g.font = `500 ${size}px ${l.family}`
    g.lineJoin = 'round'
    g.strokeStyle = o.colors.bg
    g.lineWidth = size * 0.35
    for (const h of HOURS) {
      const d = depthOf(o, h)
      // 贴着圆心或最外圈的会和别的字挤在一起
      if (d < 0.06 || d > 0.94) continue
      const at = place(o, radiusOf(o, h), 0)
      g.strokeText(`${pad(h)}:00`, ...at)
      g.fillText(`${pad(h)}:00`, ...at)
    }
  }
  g.restore()
}

/** 画好的星图上标出一天：别处压暗，一根指针穿过那天的星 */
export function paintGalaxyDay(g: CanvasRenderingContext2D, stars: YearStar[], o: GalaxyPaint, angle: number, date: string) {
  g.save()
  g.globalAlpha = 0.55
  g.fillStyle = o.colors.bg
  disc(g, o)
  g.fill()
  g.globalAlpha = 1
  g.strokeStyle = g.fillStyle = o.colors.fg
  g.lineWidth = 1.5
  g.beginPath()
  g.moveTo(...place(o, o.inner, angle))
  g.lineTo(...place(o, o.outer, angle))
  g.stroke()
  for (const s of stars) {
    if (s.date !== date) continue
    const at = place(o, radiusOf(o, s.hour), angle)
    g.beginPath()
    g.arc(...at, Math.max(2, starRadius(o, s.size)), 0, TURN)
    g.fill()
  }
  g.restore()
}
