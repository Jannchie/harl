<script setup lang="ts">
// 页面上的年轮：和分享图是同一个画法（lib/yearCard.ts 的 paintYearRing），圆心里的字用 DOM。
// 指着或用方向键走到某一天，圆心换成那天的数；点一下或按 Enter 发出 select。
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { locale } from '../../i18n'
import { fmtBig, fmtInt, monthNames, tn } from '../../lib/format'
import { providerName } from '../../lib/providers'
import { scheme } from '../../lib/scheme'
import { CARD_COLORS, paintYearRing, ringRadii } from '../../lib/yearCard'
import { yearRing } from '../../lib/yearReport'
import type { YearDay, YearReport } from '../../lib/yearTypes'

const props = defineProps<{ report: YearReport }>()
const emit = defineEmits<{ select: [date: string] }>()
const { t } = useI18n()

const box = ref<HTMLElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
/** 容器的边长，CSS 像素 */
const size = ref(0)
/** 正在看第几天；没在看是 null */
const at = ref<number | null>(null)
/** 画完之后的半径，给命中判断和圆心的字用 */
const radius = ref({ outer: 0, inner: 0, core: 0 })

const bars = computed(() => yearRing(props.report.days))
/** 能走到的最后一天：还没到的日子没有东西可看 */
const last = computed(() => props.report.days.filter((d) => d.date <= props.report.through).length - 1)
const current = computed<YearDay | null>(() => (at.value === null ? null : (props.report.days[at.value] ?? null)))
const hasData = (d: YearDay) => d.tokens > 0 || d.turns > 0

function fmtDay(iso: string, month: 'short' | 'long' = 'short'): string {
  const [y, m, d] = iso.split('-').map(Number)
  return new Intl.DateTimeFormat(locale.value, { month, day: 'numeric', weekday: 'short' }).format(new Date(y!, m! - 1, d!))
}

const summary = computed(() => {
  const r = props.report
  if (!r.busiestDay || !r.totals.activeDays) return t('yearCard.empty')
  return t('yearCard.ring.summary', {
    days: tn('year.scale.activeDays', r.totals.activeDays),
    tokens: fmtBig(r.totals.tokens),
    date: fmtDay(r.busiestDay.date, 'long'),
    peak: fmtBig(r.busiestDay.tokens),
  })
})
const valueText = computed(() => {
  const d = current.value
  if (!d) return summary.value
  const date = fmtDay(d.date, 'long')
  return hasData(d)
    ? t('yearCard.ring.day', { date, tokens: fmtInt(d.tokens), turns: tn('yearCard.ring.turns', d.turns) }) + (d.provider ? ` · ${providerName(d.provider)}` : '')
    : t('yearCard.ring.idle', { date })
})

// ---- 画 ----

function paint() {
  const el = canvas.value
  const g = el?.getContext('2d')
  if (!el || !g || size.value <= 0) return
  const dpr = window.devicePixelRatio || 1
  const px = Math.round(size.value * dpr)
  if (el.width !== px) el.width = el.height = px
  g.setTransform(px / size.value, 0, 0, px / size.value, 0, 0)
  g.clearRect(0, 0, size.value, size.value)
  // 太小时月份会挤在一起，只留一圈线
  const fontSize = size.value < 420 ? 11 : 13
  const months =
    size.value >= 300 ? { names: monthNames('short'), font: `400 ${fontSize}px ${getComputedStyle(el).fontFamily}`, size: fontSize } : undefined
  const next = ringRadii(g, size.value, months)
  const { outer, inner } = next
  if (radius.value.outer !== outer || radius.value.core !== next.core) radius.value = next
  paintYearRing(g, bars.value, {
    cx: size.value / 2,
    cy: size.value / 2,
    outer,
    inner,
    colors: CARD_COLORS[scheme.value],
    through: props.report.through,
    months,
    active: current.value?.date ?? null,
  })
}

let frame = 0
function repaint() {
  cancelAnimationFrame(frame)
  frame = requestAnimationFrame(paint)
}
watch([bars, size, at, scheme, locale, () => props.report.through], repaint)
// 换了一年，原来看着的那天不再有意义
watch(
  () => props.report.year,
  () => (at.value = null),
)

let ro: ResizeObserver | null = null
let density: MediaQueryList | null = null
/** 拖到另一块屏幕、缩放页面时 DPR 会变；查询只对当前的值成立，每次变了都要重建 */
function watchDensity() {
  density?.removeEventListener('change', watchDensity)
  density = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
  density.addEventListener('change', watchDensity)
  repaint()
}

onMounted(() => {
  if (!box.value) return
  ro = new ResizeObserver((entries) => {
    const w = entries[0]?.contentRect.width
    if (w !== undefined) size.value = w
  })
  ro.observe(box.value)
  watchDensity()
  void document.fonts?.ready.then(repaint)
})
onBeforeUnmount(() => {
  ro?.disconnect()
  density?.removeEventListener('change', watchDensity)
  cancelAnimationFrame(frame)
})

// ---- 指针和键盘 ----

/** 指针落在哪一天；圆心、圈外和还没到的日子是 null */
function hit(e: MouseEvent): number | null {
  const r = box.value?.getBoundingClientRect()
  const n = bars.value.length
  if (!r || !n) return null
  const x = e.clientX - r.left - r.width / 2
  const y = e.clientY - r.top - r.height / 2
  const d = Math.hypot(x, y)
  if (d < radius.value.inner * 0.85 || d > r.width / 2) return null
  const turn = Math.PI * 2
  const a = (Math.atan2(x, -y) + turn) % turn
  // 线的角度是数据给的，这里只按均匀分布取整再对齐到第一根
  const i = Math.round(((a - bars.value[0]!.angle) / turn) * n + n) % n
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
      :style="{ width: `${radius.core * 1.8}px`, height: `${radius.core * 1.8}px`, '--n': `${Math.max(20, radius.core * 0.52)}px` }"
      aria-hidden="true"
    >
      <template v-if="current">
        <span class="text-sm ink-muted">{{ fmtDay(current.date) }}</span>
        <template v-if="hasData(current)">
          <span class="num text-[length:var(--n)] font-medium leading-tight">{{ fmtBig(current.tokens) }}</span>
          <span class="text-sm">{{ t('yearCard.tokens') }}</span>
          <span class="num text-sm ink-muted">{{ tn('yearCard.ring.turns', current.turns) }}</span>
        </template>
        <span v-else class="mt-1 text-sm ink-soft">{{ t('yearCard.ring.none') }}</span>
      </template>
      <!-- 一根线是一天，圆心就数天；tokens 总数是下一节的事 -->
      <template v-else-if="report.totals.activeDays > 0">
        <span class="num text-[length:var(--n)] font-medium leading-tight">{{ fmtInt(report.totals.activeDays) }}</span>
        <span class="text-sm">{{ t('yearCard.stat.activeDays') }}</span>
      </template>
    </div>
  </div>
</template>
