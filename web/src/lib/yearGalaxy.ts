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

type Disc = Pick<GalaxyPaint, 'cx' | 'cy' | 'inner' | 'outer'>

/** 旋臂：越往圆心越落后，最外圈和月份对齐 */
const TWIST = 0.6
const lag = (o: Disc, r: number) => TWIST * Math.max(0, 1 - (r - o.inner) / (o.outer - o.inner))
const place = (o: Disc, r: number, a: number): Point => {
  const b = a - lag(o, r)
  return [o.cx + Math.sin(b) * r, o.cy - Math.cos(b) * r]
}
/** place 反过来：盘上一点（相对圆心）在一年里的位置，0–2π */
export function galaxyAngle(o: Disc, x: number, y: number): number {
  return (Math.atan2(x, -y) + lag(o, Math.hypot(x, y)) + TURN * 2) % TURN
}
/** 沿着旋臂从里到外的一条线 */
function arm(g: CanvasRenderingContext2D, o: Disc, a: number, back = false) {
  for (let i = 0; i <= 24; i++) g.lineTo(...place(o, o.inner + (o.outer - o.inner) * ((back ? 24 - i : i) / 24), a))
}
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

// ---- 云气 ----

/** 一年 × 一天切成小格；里外各多留几格，云气才能漫过圆心和最外圈 */
const GAS_DAYS = 180
const GAS_HOURS = 48
const GAS_PAD = 8
const GAS_ROWS = GAS_HOURS + GAS_PAD * 2
/** 云气按这个边长算好再放大：它本来就是糊的 */
const GAS_PX = 440

const rgb = (hex: string): [number, number, number] => {
  const n = parseInt(hex.slice(1), 16)
  return [n >> 16, (n >> 8) & 255, n & 255]
}

/** 每格四个数：预乘过的红绿蓝和浓度。会话越多、越大就越浓 */
function gasField(stars: YearStar[], o: GalaxyPaint): Float32Array {
  let field = new Float32Array(GAS_DAYS * GAS_ROWS * 4)
  const tones = new Map(Object.entries(o.colors.tone).map(([k, v]) => [k, rgb(v)]))
  for (const s of stars) {
    const day = Math.floor((s.angle / TURN) * GAS_DAYS) % GAS_DAYS
    const at = (day * GAS_ROWS + GAS_PAD + Math.floor(depthOf(o, s.hour) * GAS_HOURS)) * 4
    const w = 0.15 + s.size
    tones.get(providerTone(s.provider))!.forEach((c, k) => (field[at + k]! += c * w))
    field[at + 3]! += w
  }
  // 两个方向各抹开几遍；绕圈的方向首尾相接，里外的方向到头为止
  for (let pass = 0; pass < 6; pass++) {
    const next = new Float32Array(field.length)
    for (let d = 0; d < GAS_DAYS; d++) {
      for (let h = 0; h < GAS_ROWS; h++) {
        const cell = (dd: number, hh: number) => (((d + dd + GAS_DAYS) % GAS_DAYS) * GAS_ROWS + Math.min(GAS_ROWS - 1, Math.max(0, h + hh))) * 4
        const around = [cell(0, 0), cell(1, 0), cell(-1, 0), cell(0, 1), cell(0, -1)]
        for (let k = 0; k < 4; k++) next[around[0]! + k] = around.reduce((a, c) => a + field[c + k]!, 0) / 5
      }
    }
    field = next
  }
  return field
}

/** 平滑的随机起伏，0–1 */
function noise() {
  const rnd = seeded(7)
  const lattice = Float32Array.from({ length: 4096 }, rnd)
  const at = (x: number, y: number) => lattice[((y & 63) << 6) | (x & 63)]!
  const ease = (t: number) => t * t * (3 - 2 * t)
  const value = (x: number, y: number) => {
    const ix = Math.floor(x)
    const iy = Math.floor(y)
    const u = ease(x - ix)
    const v = ease(y - iy)
    return (at(ix, iy) * (1 - u) + at(ix + 1, iy) * u) * (1 - v) + (at(ix, iy + 1) * (1 - u) + at(ix + 1, iy + 1) * u) * v
  }
  /** 四层叠起来，越细的越弱 */
  return (x: number, y: number) => (value(x, y) * 8 + value(x * 2 + 17, y * 2 + 5) * 4 + value(x * 4 + 3, y * 4 + 29) * 2 + value(x * 8 + 11, y * 8 + 41)) / 15
}

/** 逐像素算要两百来毫秒，而结果只取决于数据：改大小、换深浅色、导出图片都用同一张 */
const gasCache = new WeakMap<YearStar[], HTMLCanvasElement>()

function gasLayer(stars: YearStar[], o: GalaxyPaint): HTMLCanvasElement {
  const cached = gasCache.get(stars)
  if (cached) return cached
  const field = gasField(stars, o)
  let top = 0
  for (let i = 3; i < field.length; i += 4) top = Math.max(top, field[i]!)
  const layer = document.createElement('canvas')
  layer.width = layer.height = GAS_PX
  gasCache.set(stars, layer)
  const lg = layer.getContext('2d')
  if (!lg || top <= 0) return layer
  const image = lg.createImageData(GAS_PX, GAS_PX)
  const fbm = noise()
  const unit = { ...o, cx: 0, cy: 0, inner: o.inner / o.outer, outer: 1 }
  const px = [0, 0, 0, 0]
  for (let y = 0; y < GAS_PX; y++) {
    for (let x = 0; x < GAS_PX; x++) {
      const nx = (x + 0.5) / (GAS_PX / 2) - 1
      const ny = (y + 0.5) / (GAS_PX / 2) - 1
      if (nx * nx + ny * ny > 1) continue
      // 先把位置揉一下再取浓度，边缘才是丝缕而不是圆弧
      const wx = fbm(nx * 4 + 10, ny * 4 + 10) - 0.5
      const wy = fbm(nx * 4 + 40, ny * 4 + 25) - 0.5
      const sx = nx + wx * 0.16
      const sy = ny + wy * 0.16
      const row = ((Math.hypot(sx, sy) - unit.inner) / (1 - unit.inner)) * GAS_HOURS + GAS_PAD - 0.5
      if (row < 0 || row >= GAS_ROWS - 1) continue
      const col = (galaxyAngle(unit, sx, sy) / TURN) * GAS_DAYS - 0.5 + GAS_DAYS
      const c0 = Math.floor(col)
      const r0 = Math.floor(row)
      const u = col - c0
      const v = row - r0
      px.fill(0)
      for (const [dc, dr, w] of [[0, 0, (1 - u) * (1 - v)], [1, 0, u * (1 - v)], [0, 1, (1 - u) * v], [1, 1, u * v]] as const) {
        const cell = (((c0 + dc) % GAS_DAYS) * GAS_ROWS + r0 + dr) * 4
        for (let k = 0; k < 4; k++) px[k]! += field[cell + k]! * w
      }
      const amount = px[3]!
      if (amount <= 0) continue
      const dense = (amount / top) ** 0.5
      // 起伏的脊线是亮丝，谷底是暗带
      const n = fbm(nx * 7 + wx * 5 + 3, ny * 7 + wy * 5 + 8)
      const ridge = 1 - Math.abs(n * 2 - 1)
      const light = dense * (0.15 + 1.25 * ridge ** 3)
      const glow = Math.max(0, light - 0.55) * 0.9
      const at = (y * GAS_PX + x) * 4
      for (let k = 0; k < 3; k++) {
        const c = px[k]! / amount
        image.data[at + k] = c + (255 - c) * Math.min(0.6, glow)
      }
      image.data[at + 3] = 255 * Math.min(0.92, light)
    }
  }
  lg.putImageData(image, 0, 0)
  return layer
}

function paintGas(g: CanvasRenderingContext2D, stars: YearStar[], o: GalaxyPaint) {
  g.imageSmoothingQuality = 'high'
  g.drawImage(gasLayer(stars, o), o.cx - o.outer, o.cy - o.outer, o.outer * 2, o.outer * 2)
}

// ---- 星 ----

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
  // 每个月的分界
  g.globalAlpha = 0.45
  for (let m = 0; m < 12; m++) {
    g.beginPath()
    arm(g, o, (m / 12) * TURN)
    g.stroke()
  }
  g.globalAlpha = 1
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

/** 只露出一年里到 angle 为止的部分，开场时扫一圈用 */
export function clipGalaxy(g: CanvasRenderingContext2D, o: Disc, angle: number) {
  g.beginPath()
  arm(g, o, 0)
  const steps = Math.max(2, Math.ceil((angle / TURN) * 120))
  for (let i = 1; i <= steps; i++) g.lineTo(...place(o, o.outer, (angle * i) / steps))
  arm(g, o, angle, true)
  for (let i = steps; i >= 0; i--) g.lineTo(...place(o, o.inner * 0.75, (angle * i) / steps))
  g.closePath()
  g.clip()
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
  arm(g, o, angle)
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
