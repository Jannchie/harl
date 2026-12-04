<script setup lang="ts">
// 用量随时间的柱状图：一天一根（点太多时一周一根）。一个系列，所以没有图例，标题说画的是什么。
// 规格照 dataviz：柱子细、朝数据的一端 4px 圆角、贴基线的一端是直的；网格线和轴是退到后面的细线；
// 悬停时这一根所在的整条变亮，浮层给出日期和两个量（当前看的在前）；横轴隔几根标一个日期；另有一张只给读屏的表。
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { locale } from '../i18n'
import { compact, localDate, shortDate, usd } from '../lib/format'
import type { Point } from '../lib/summary'
import { niceMax } from '../lib/summary'

const props = defineProps<{ points: Point[]; weekly: boolean; metric: 'tokens' | 'cost' }>()
const { t } = useI18n()

/** 横轴最多标几个日期 */
const X_LABELS = 6

const value = (p: Point) => (props.metric === 'cost' ? p.cost : p.tokens)
const format = (n: number) => (props.metric === 'cost' ? usd(n) : compact(n))
const top = computed(() => niceMax(Math.max(...props.points.map(value), 0)))
const ticks = computed(() => [1, 0.5, 0].map((f) => ({ at: f, label: format(top.value * f) })))
const hasData = computed(() => props.points.some((p) => value(p) > 0))

/** 横轴的刻度：均匀取几根，首尾一定有 */
const xTicks = computed(() => {
  const n = props.points.length
  const count = Math.min(n, X_LABELS)
  const picked = new Set(Array.from({ length: count }, (_, k) => (count === 1 ? 0 : Math.round((k * (n - 1)) / (count - 1)))))
  return [...picked].map((i) => ({ i, label: shortDate(props.points[i]!.date), at: ((i + 0.5) / n) * 100, edge: i === 0 ? 'start' : i === n - 1 ? 'end' : '' }))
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
    <div class="trend__axis" aria-hidden="true">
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
  /* 窗口够高时图跟着长高一些，免得大屏上是又宽又扁的一条；59rem 大致是页面上其余内容的高度，
     所以 1080 高的窗口里还是 12rem，整页仍然一屏放得下 */
  height: clamp(12rem, 100dvh - 59rem, 18rem);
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
