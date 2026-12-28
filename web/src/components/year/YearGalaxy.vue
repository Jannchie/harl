<script setup lang="ts">
// 页面上的星图：和分享图是同一个画法（lib/yearGalaxy.ts），圆心里的字用 DOM。
// 指着或用方向键走到某一天，圆心换成那天的数；点一下或按 Enter 发出 select。
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { locale } from '../../i18n'
import { fmtBig, fmtInt, fmtMonthDay, monthNames, tn } from '../../lib/format'
import { useElementWidth } from '../../lib/media'
import { providerName } from '../../lib/providers'
import { scheme } from '../../lib/scheme'
import { CARD_COLORS } from '../../lib/yearCardPen'
import { clipGalaxy, galaxyAngle, galaxyRadii, paintGalaxy, paintGalaxyDay, type GalaxyPaint } from '../../lib/yearGalaxy'
import type { YearDay, YearReport } from '../../lib/yearTypes'

const props = defineProps<{ report: YearReport }>()
const emit = defineEmits<{ select: [date: string] }>()
const { t } = useI18n()

const box = ref<HTMLElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
/** 容器的边长，CSS 像素 */
const size = useElementWidth(box)
/** 圆盘在浅色页面上也是深色的，圆心里的字跟着它 */
const colors = CARD_COLORS.dark
/** 正在看第几天；没在看是 null */
const at = ref<number | null>(null)
/** 画完之后的半径，给命中判断和圆心的字用 */
const radius = ref({ outer: 0, inner: 0, core: 0 })

/** 能走到的最后一天：还没到的日子没有东西可看 */
const last = computed(() => props.report.days.filter((d) => d.date <= props.report.through).length - 1)
const current = computed<YearDay | null>(() => (at.value === null ? null : (props.report.days[at.value] ?? null)))
/** 一天占一小格，取格子中间 */
const angleOf = (i: number) => ((i + 0.5) / props.report.days.length) * Math.PI * 2
const hasData = (d: YearDay) => d.tokens > 0 || d.turns > 0

const fmtDay = (date: string, month: 'short' | 'long' = 'short') => fmtMonthDay(date, { month, weekday: 'short' })

const summary = computed(() => {
  const r = props.report
  const peak = r.busiestDay
  if (!peak) return ''
  return t('yearCard.ring.summary', {
    days: tn('year.scale.activeDays', r.totals.activeDays),
    tokens: fmtBig(r.totals.tokens),
    date: fmtDay(peak.date, 'long'),
    peak: fmtBig(peak.tokens),
  })
})
const valueText = computed(() => {
  const d = current.value
  if (!d) return summary.value
  const date = fmtDay(d.date, 'long')
  // 没有用量的日子（那天只用了没留用量的来源）只说几轮
  return hasData(d)
    ? t(d.tokens > 0 ? 'yearCard.ring.day' : 'yearCard.ring.dayTurns', { date, tokens: fmtInt(d.tokens), turns: tn('yearCard.ring.turns', d.turns) }) + (d.provider ? ` · ${providerName(d.provider)}` : '')
    : t('yearCard.ring.idle', { date })
})

// ---- 画 ----

/** 几千颗星画一次要几十毫秒：先画在另一块画布上，指着不同的日子时只贴图 */
interface Sky {
  canvas: HTMLCanvasElement
  /** 没有星的空盘，开场时垫在下面 */
  empty: HTMLCanvasElement
  paint: GalaxyPaint
}
let sky: Sky | null = null

function layer(px: number): [HTMLCanvasElement, CanvasRenderingContext2D | null] {
  const el = document.createElement('canvas')
  el.width = el.height = px
  const g = el.getContext('2d')
  g?.scale(px / size.value, px / size.value)
  return [el, g]
}

function paintSky(px: number): Sky | null {
  const [full, g] = layer(px)
  const [empty, eg] = layer(px)
  if (!g || !eg || !canvas.value) return null
  // 太小时月份会挤在一起，只留星
  const labels =
    size.value >= 300
      ? {
          months: monthNames('short'),
          color: CARD_COLORS[scheme.value].fg2,
          family: getComputedStyle(canvas.value).fontFamily,
          size: size.value < 420 ? 11 : 13,
        }
      : undefined
  const r = galaxyRadii(g, size.value, labels)
  if (radius.value.outer !== r.outer || radius.value.core !== r.core) radius.value = r
  const paint: GalaxyPaint = {
    cx: size.value / 2,
    cy: size.value / 2,
    outer: r.outer,
    inner: r.inner,
    colors,
    startHour: props.report.rhythm.quietUntil,
    labels,
  }
  paintGalaxy(g, props.report.stars, paint)
  paintGalaxy(eg, [], paint)
  return { canvas: full, empty, paint }
}

function paint() {
  const el = canvas.value
  const g = el?.getContext('2d')
  if (!el || !g || size.value <= 0) return
  const px = Math.round(size.value * (window.devicePixelRatio || 1))
  if (el.width !== px) {
    el.width = el.height = px
    sky = null
  }
  sky ??= paintSky(px)
  if (!sky) return
  g.setTransform(1, 0, 0, 1, 0, 0)
  g.clearRect(0, 0, px, px)
  if (opened.value < 1) {
    g.drawImage(sky.empty, 0, 0)
    g.setTransform(px / size.value, 0, 0, px / size.value, 0, 0)
    g.save()
    clipGalaxy(g, sky.paint, opened.value * Math.PI * 2)
    g.drawImage(sky.canvas, 0, 0, size.value, size.value)
    g.restore()
    return
  }
  g.drawImage(sky.canvas, 0, 0)
  const day = current.value
  if (!day || at.value === null) return
  g.setTransform(px / size.value, 0, 0, px / size.value, 0, 0)
  paintGalaxyDay(g, props.report.stars, sky.paint, angleOf(at.value), day.date)
}

let frame = 0
function repaint() {
  cancelAnimationFrame(frame)
  frame = requestAnimationFrame(paint)
}
function redraw() {
  sky = null
  repaint()
}
watch([size, scheme, locale, () => props.report], redraw)
watch(at, repaint)

/** 开场：星从 1 月铺到 12 月，0–1 */
const OPENING_MS = 2200
const opened = ref(1)
let opening = 0
function open() {
  cancelAnimationFrame(opening)
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  opened.value = 0
  let start = 0
  const step = (now: number) => {
    // 第一帧要画整张星图，从画完之后起算
    start ||= now
    const p = Math.min(1, (now - start) / OPENING_MS)
    opened.value = p * p * (3 - 2 * p)
    paint()
    if (p < 1) opening = requestAnimationFrame(step)
  }
  opening = requestAnimationFrame(step)
}
// 换了一年，原来看着的那天不再有意义
watch(
  () => props.report.year,
  () => {
    at.value = null
    open()
  },
)

let density: MediaQueryList | null = null
/** 拖到另一块屏幕、缩放页面时 DPR 会变；查询只对当前的值成立，每次变了都要重建 */
function watchDensity() {
  density?.removeEventListener('change', watchDensity)
  density = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
  density.addEventListener('change', watchDensity)
  redraw()
}

onMounted(() => {
  watchDensity()
  open()
  void document.fonts?.ready.then(redraw)
})
onBeforeUnmount(() => {
  density?.removeEventListener('change', watchDensity)
  cancelAnimationFrame(frame)
  cancelAnimationFrame(opening)
})

// ---- 指针和键盘 ----

/** 指针落在哪一天；圆心、圈外和还没到的日子是 null */
function hit(e: MouseEvent): number | null {
  const r = box.value?.getBoundingClientRect()
  const n = props.report.days.length
  if (!r || !n) return null
  const x = e.clientX - r.left - r.width / 2
  const y = e.clientY - r.top - r.height / 2
  const d = Math.hypot(x, y)
  if (d < radius.value.inner * 0.85 || d > r.width / 2) return null
  const a = galaxyAngle({ cx: 0, cy: 0, ...radius.value }, x, y)
  const i = Math.min(n - 1, Math.floor((a / (Math.PI * 2)) * n))
  return i <= last.value ? i : null
}

function onMove(e: PointerEvent) {
  // 触屏由 onClick 处理：手指划过是在滚动页面
  if (e.pointerType !== 'touch') at.value = hit(e)
}
function onLeave(e: PointerEvent) {
  if (e.pointerType !== 'touch') at.value = null
}

let touch = false
function onDown(e: PointerEvent) {
  touch = e.pointerType === 'touch'
}

function choose(i: number | null) {
  const d = i === null ? null : props.report.days[i]
  if (d && hasData(d)) emit('select', d.date)
}

function onClick(e: MouseEvent) {
  const i = hit(e)
  // 触屏没有悬停：第一下先看，再点同一天才算选
  if (touch && i !== at.value) {
    at.value = i
    return
  }
  choose(i)
}

/** 往前或往后一个月，落在同一号；那个月没有这一号就是月底 */
function monthStep(i: number, dir: 1 | -1): number {
  const days = props.report.days
  const date = days[i]!.date
  const m = Number(date.slice(5, 7)) + dir
  if (m < 1) return 0
  if (m > 12) return days.length - 1
  const key = `${date.slice(0, 5)}${String(m).padStart(2, '0')}`
  const first = days.findIndex((d) => d.date.startsWith(key))
  return first + days.filter((d) => d.date.startsWith(key) && d.date.slice(8) <= date.slice(8)).length - 1
}

function onKey(e: KeyboardEvent) {
  if (last.value < 0 || e.ctrlKey || e.metaKey || e.altKey) return
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault()
    choose(at.value)
    return
  }
  if (e.key === 'Escape' && at.value !== null) {
    at.value = null
    return
  }
  const i = at.value
  const start = () => {
    const busiest = props.report.days.findIndex((d) => d.date === props.report.busiestDay?.date)
    return busiest >= 0 ? busiest : last.value
  }
  const moves: Record<string, () => number> = {
    ArrowRight: () => (i === null ? start() : i + 1),
    ArrowUp: () => (i === null ? start() : i + 1),
    ArrowLeft: () => (i === null ? start() : i - 1),
    ArrowDown: () => (i === null ? start() : i - 1),
    PageUp: () => (i === null ? start() : monthStep(i, 1)),
    PageDown: () => (i === null ? start() : monthStep(i, -1)),
    Home: () => 0,
    End: () => last.value,
  }
  const move = moves[e.key]
  if (!move) return
  e.preventDefault()
  at.value = Math.min(last.value, Math.max(0, move()))
}
</script>

<template>
  <!-- 读屏把它当滑块：值是第几天，读出来的是那天的日期和数 -->
  <div
    ref="box"
    role="slider"
    tabindex="0"
    class="relative aspect-square w-full select-none rounded-full kbd-ring"
    :class="{ 'cursor-pointer': current && hasData(current) }"
    :aria-label="t('yearCard.ring.label', { year: report.year })"
    :aria-valuemin="1"
    :aria-valuemax="Math.max(1, last + 1)"
    :aria-valuenow="(at ?? Math.max(0, last)) + 1"
    :aria-valuetext="valueText"
    @pointerdown="onDown"
    @pointermove="onMove"
    @pointerleave="onLeave"
    @click="onClick"
    @keydown="onKey"
    @blur="at = null"
  >
    <canvas ref="canvas" class="absolute inset-0 h-full w-full" aria-hidden="true" />
    <div
      v-if="radius.core > 0"
      class="pointer-events-none absolute inset-0 m-auto flex flex-col items-center justify-center text-center"
      :style="{ width: `${radius.core * 1.8}px`, height: `${radius.core * 1.8}px`, '--n': `${Math.max(20, radius.core * 0.52)}px`, color: colors.fg }"
      aria-hidden="true"
    >
      <template v-if="current">
        <span class="text-sm" :style="{ color: colors.fg2 }">{{ fmtDay(current.date) }}</span>
        <template v-if="current.tokens > 0">
          <span class="num text-[length:var(--n)] font-medium leading-tight">{{ fmtBig(current.tokens) }}</span>
          <span class="text-sm">{{ t('yearCard.tokens') }}</span>
          <span class="num text-sm" :style="{ color: colors.fg2 }">{{ tn('yearCard.ring.turns', current.turns) }}</span>
        </template>
        <span v-else-if="current.turns > 0" class="num text-xl font-medium">{{ tn('yearCard.ring.turns', current.turns) }}</span>
        <span v-else class="mt-1 text-sm" :style="{ color: colors.fg2 }">{{ t('yearCard.ring.none') }}</span>
      </template>
      <!-- 转一圈是一年，圆心就数天；tokens 总数是下一节的事 -->
      <template v-else>
        <span class="num text-[length:var(--n)] font-medium leading-tight">{{ fmtInt(report.totals.activeDays) }}</span>
        <span class="text-sm">{{ t('yearCard.stat.activeDays') }}</span>
      </template>
    </div>
  </div>
</template>
