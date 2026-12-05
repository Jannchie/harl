<script setup lang="ts">
// 用量随时间的柱状图：一天一根（点太多时一周一根）。一个系列，所以没有图例，标题说画的是什么。
// 规格照 dataviz：柱子细、朝数据的一端 4px 圆角、贴基线的一端是直的；网格线和轴是退到后面的细线；
// 悬停时这一根所在的整条变亮，浮层给出日期和两个量（当前看的在前）；横轴按放得下几个来标日期；另有一张只给读屏的表。
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { locale } from '../i18n'
import { compact, localDate, shortDate, usd } from '../lib/format'
import type { Point } from '../lib/summary'
import { niceMax } from '../lib/summary'

const props = defineProps<{ points: Point[]; weekly: boolean; metric: 'tokens' | 'cost' }>()
const { t } = useI18n()

/** 横轴最多标几个日期 */
const X_LABELS = 8
/** 相邻两个日期之间至少空这么多（px） */
const X_GAP = 16

const value = (p: Point) => (props.metric === 'cost' ? p.cost : p.tokens)
const format = (n: number) => (props.metric === 'cost' ? usd(n) : compact(n))
const top = computed(() => niceMax(Math.max(...props.points.map(value), 0)))
const ticks = computed(() => [1, 0.5, 0].map((f) => ({ at: f, label: format(top.value * f) })))
const hasData = computed(() => props.points.some((p) => value(p) > 0))

// ---- 横轴的日期：标几个看放得下几个 ----
const axis = ref<HTMLElement | null>(null)
const axisWidth = ref(0)
/** 每个日期画出来有多宽（px） */
const labelWidths = shallowRef(new Map<string, number>())

/** 把没量过的日期放进横轴里量宽度。量真的元素而不是用 canvas 估：字体、等宽数字、中日文和数字之间自动加的空都在里面 */
function measure(again = false) {
  const el = axis.value
  if (!el) return
  const known = again ? new Map<string, number>() : labelWidths.value
  const fresh = [...new Set(props.points.map((p) => shortDate(p.date)))].filter((s) => !known.has(s))
  if (!again && !fresh.length) return
  const probes = fresh.map((s) => {
    const span = document.createElement('span')
    span.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap'
    span.textContent = s
    return span
  })
  el.append(...probes)
  const widths = new Map(known)
  probes.forEach((span, k) => widths.set(fresh[k]!, span.getBoundingClientRect().width))
  for (const span of probes) span.remove()
  labelWidths.value = widths
}

const resized = new ResizeObserver(([entry]) => (axisWidth.value = entry!.contentRect.width))
// 没数据时横轴不在页面上，所以跟着这个元素走
watch(
  axis,
  (el) => {
    resized.disconnect()
    if (!el) return
    resized.observe(el)
    axisWidth.value = el.clientWidth
    measure()
  },
  { flush: 'post' },
)
watch([() => props.points, locale], () => measure(), { flush: 'post' })
// 字体到了之后宽度会变，重量一遍
onMounted(() => void document.fonts.ready.then(() => measure(true)))
onBeforeUnmount(() => resized.disconnect())

/**
 * 横轴的刻度：均匀取几根，首尾一定有；从最多的开始试，取第一个互不挨着的数目。
 * 每个日期对着自己那根柱子居中，会伸出图外的那一头收回来贴着边
 */
const xTicks = computed(() => {
  const n = props.points.length
  const width = axisWidth.value
  const labels = props.points.map((p) => shortDate(p.date))
  const sizes = labels.map((s) => labelWidths.value.get(s))
  // 宽度还没量出来：先不画，免得画出来再跳
  if (!n || !width || sizes.includes(undefined)) return []
  const tick = (i: number) => {
    const w = sizes[i]!
    const center = ((i + 0.5) / n) * width
    const edge = center - w / 2 < 0 ? 'start' : center + w / 2 > width ? 'end' : ''
    const left = edge === 'start' ? 0 : edge === 'end' ? width - w : center - w / 2
    return { i, label: labels[i]!, at: ((i + 0.5) / n) * 100, edge, left, right: left + w }
  }
  for (let count = Math.min(n, X_LABELS); count > 1; count--) {
    const step = (n - 1) / (count - 1)
    // 隔得不一样远的取法只在柱子密的时候用：柱子稀时差一根也看得出来
    if (count > 2 && !Number.isInteger(step) && step < 4) continue
    const picked = Array.from({ length: count }, (_, k) => tick(Math.round(k * step)))
    if (picked.every((x, k) => k === 0 || x.left - picked[k - 1]!.right >= X_GAP)) return picked
  }
  // 连两个都放不下（或只有一根）：只标最近的那个
  return [tick(n - 1)]
})

const hover = ref<number | null>(null)
const weekday = computed(() => new Intl.DateTimeFormat(locale.value, { weekday: 'short', timeZone: 'UTC' }))
const label = (p: Point) => (props.weekly ? t('stats.weekOf', { date: localDate(p.date) }) : localDate(p.date))
/** 浮层：横向位置跟着这一根走，同时按同一个比例往回挪，所以到了两头也不会伸出图外 */
const tip = computed(() => {
  const p = hover.value == null ? undefined : props.points[hover.value]
  if (!p) return null
  const x = ((hover.value! + 0.5) / props.points.length) * 100
  const rows = [
    { key: 'tokens', name: t('stats.tokens'), text: compact(p.tokens) },
    { key: 'cost', name: t('stats.cost'), text: usd(p.cost) },
  ]
  return {
    x,
    // 浮在这一根的顶上
    y: Math.max(1.5, (value(p) / top.value) * 100),
    title: props.weekly ? label(p) : `${weekday.value.format(Date.parse(`${p.date}T00:00:00Z`))} · ${label(p)}`,
    rows: props.metric === 'cost' ? rows.reverse() : rows,
  }
})
</script>

<template>
  <p v-if="!hasData" class="chart-empty">{{ t('stats.empty') }}</p>
  <div v-else class="trend">
    <div class="trend__plot" @pointerleave="hover = null">
      <div v-for="tick in ticks" :key="tick.at" class="trend__grid" :class="{ 'is-base': tick.at === 0 }" :style="{ bottom: `${tick.at * 100}%` }">
        <span class="trend__tick">{{ tick.label }}</span>
      </div>
      <div class="trend__bars">
        <div v-for="(p, i) in points" :key="p.date" class="trend__band" :class="{ 'is-hover': hover === i }" @pointerenter="hover = i">
          <div v-if="value(p) > 0" class="trend__bar" :style="{ height: `${Math.max(1.5, (value(p) / top) * 100)}%` }" />
        </div>
      </div>
      <div v-if="tip" class="popover trend__tip" :style="{ left: `${tip.x}%`, bottom: `calc(${tip.y}% + 0.5rem)`, transform: `translateX(-${tip.x}%)` }" role="status">
        <span class="trend__tip-title">{{ tip.title }}</span>
        <span v-for="(r, i) in tip.rows" :key="r.key" class="trend__tip-row" :class="{ 'is-minor': i > 0 }">
          <span class="trend__swatch" aria-hidden="true" />
          <span class="trend__tip-name">{{ r.name }}</span>
          <span class="trend__tip-value">{{ r.text }}</span>
        </span>
      </div>
    </div>
    <div ref="axis" class="trend__axis" aria-hidden="true">
      <span v-for="x in xTicks" :key="x.i" class="trend__date" :class="x.edge && `is-${x.edge}`" :style="{ left: `${x.at}%` }">{{ x.label }}</span>
    </div>
    <!-- 表格不认 height 和 overflow：把 sr-only 直接加在 table 上，它还是占着整张表的高，页面底下会多出一截能滚的空白 -->
    <div class="sr-only">
      <table>
        <caption>
          {{ weekly ? t('stats.weekly') : t('stats.daily') }}
        </caption>
        <thead>
          <tr>
            <th>{{ t('stats.date') }}</th>
            <th>{{ metric === 'cost' ? t('stats.cost') : t('stats.tokens') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="p in points" :key="p.date">
            <td>{{ label(p) }}</td>
            <td>{{ format(value(p)) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.trend {
  display: grid;
  gap: 0.5rem;
  /* 左边给纵轴的数字留的位置 */
  --gutter: 2.75rem;
}

.trend__plot {
  position: relative;
  /* 高度由放它的页面按剩下的高度定（见 SummaryView 的 fit），没人定就是 12rem */
  height: var(--trend-h, 12rem);
  margin-left: var(--gutter);
}

.trend__grid {
  position: absolute;
  right: 0;
  left: 0;
  border-top: 1px dashed var(--chart-grid);
}

/* 基线是实线，比网格线重一档 */
.trend__grid.is-base {
  border-top: 1px solid var(--chart-axis);
}

.trend__tick {
  position: absolute;
  right: calc(100% + 0.5rem);
  transform: translateY(-50%);
  font-size: 0.6875rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
  white-space: nowrap;
}

.trend__bars {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: flex-end;
}

/* 一根柱子占的那一条：悬停的命中区是整条，比柱子本身大 */
.trend__band {
  display: flex;
  flex: 1;
  align-items: flex-end;
  justify-content: center;
  min-width: 0;
  height: 100%;
  border-radius: 4px 4px 0 0;
  transition: background-color var(--duration-fast) var(--ease);
}

.trend__band.is-hover {
  background: color-mix(in srgb, var(--text) 7%, transparent);
}

.trend__bar {
  width: 68%;
  min-width: 2px;
  /* 一般不超过 22px；只有几根（7 天）而图又很宽时跟着所在的那一条放粗些，不然是几根细线隔得老远 */
  max-width: clamp(22px, 30%, 48px);
  border-radius: 4px 4px 0 0;
  background: var(--chart-1);
  transition: background-color var(--duration-fast) var(--ease);
}

.trend__band.is-hover > .trend__bar {
  background: color-mix(in srgb, var(--chart-1) 78%, var(--text));
}

.trend__tip {
  position: absolute;
  z-index: 5;
  display: grid;
  gap: 0.25rem;
  min-width: 9.5rem;
  padding: 0.5rem 0.625rem;
  font-size: 0.75rem;
  white-space: nowrap;
  pointer-events: none;
}

.trend__tip-title {
  color: var(--text-2);
}

.trend__tip-row {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  font-variant-numeric: tabular-nums;
  color: var(--text);
}

.trend__tip-name {
  flex: 1;
  margin-right: 0.75rem;
}

.trend__tip-value {
  font-weight: 500;
}

/* 系列的色块；没在图上画的那个量没有色块，位置留着让名字对齐 */
.trend__swatch {
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 2px;
  background: var(--chart-1);
}

.trend__tip-row.is-minor {
  color: var(--text-2);
}

.trend__tip-row.is-minor > .trend__swatch {
  background: transparent;
}

.trend__tip-row.is-minor > .trend__tip-value {
  font-weight: 400;
}

.trend__axis {
  position: relative;
  height: 1rem;
  margin-left: var(--gutter);
  font-size: 0.6875rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
}

.trend__date {
  position: absolute;
  top: 0;
  transform: translateX(-50%);
  white-space: nowrap;
}

/* 两头的日期贴着图的边，不伸出去 */
.trend__date.is-start {
  left: 0 !important;
  transform: none;
}

.trend__date.is-end {
  right: 0;
  left: auto !important;
  transform: none;
}

.chart-empty {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--text-3);
}
</style>
